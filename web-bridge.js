'use strict'
const http = require('node:http')
const { randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')

const PAIR_TIMEOUT = 3 * 60 * 1000
const IDLE_TIMEOUT = 15 * 60 * 1000
const POLL_TIMEOUT = 15000
const LINK_TIMEOUT = 25000
const ACTION_TIMEOUT = 30000
const BODY_TIMEOUT = 5000
const MAX_BODY = 1024 * 1024
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const TARGET_ID = /^\d{1,16}$/

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function fields(value, ...names) {
  return object(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name))
}
function bounded(value, max) {
  return typeof value === 'string' && value.length <= max
}
function uuid(value) {
  return typeof value === 'string' && UUID.test(value)
}
function targetId(value) {
  return typeof value === 'string' && TARGET_ID.test(value)
}
function webUrl(value) {
  if (!bounded(value, 2048) || /[\s\u0000-\u001f\u007f]/u.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch { return false }
}
function page(value) {
  if (!fields(value, 'url', 'title', 'text', 'pageId', 'elements') ||
    !webUrl(value.url) || !bounded(value.title, 200) || !bounded(value.text, 12000) ||
    !uuid(value.pageId) || !Array.isArray(value.elements) || value.elements.length > 80) return false
  const ids = new Set()
  for (const element of value.elements) {
    if (!object(element) || !targetId(element.id) || ids.has(element.id) || !bounded(element.label, 160)) return false
    if (element.kind === 'link') {
      if (!fields(element, 'id', 'label', 'kind', 'href') || !webUrl(element.href)) return false
    } else if (element.kind !== 'button' || !fields(element, 'id', 'label', 'kind')) return false
    ids.add(element.id)
  }
  return true
}
function authorized(req, session) {
  if (req.headers.host !== '127.0.0.1:' + session.port || !EXTENSION_ORIGIN.test(req.headers.origin || '') ||
    (session.origin && session.origin !== req.headers.origin)) return false
  const header = req.headers.authorization || ''
  if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) return false
  return timingSafeEqual(Buffer.from(header.slice(7)), Buffer.from(session.secret))
}
function reply(res, status, value, origin) {
  if (res.destroyed || res.writableEnded) return
  const payload = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
  })
  res.end(payload)
}
function errorReply(res, status, origin) {
  reply(res, status, { error: 'Запрос отклонён.' }, origin)
}
function readBody(req, res, origin) {
  return new Promise(resolve => {
    if (Number(req.headers['content-length']) > MAX_BODY) {
      errorReply(res, 413, origin)
      resolve(null)
      return
    }
    let size = 0
    const chunks = []
    const finish = (status, data = null) => {
      clearTimeout(timer)
      req.removeListener('data', dataReceived)
      req.removeListener('end', ended)
      req.removeListener('close', closed)
      if (status) errorReply(res, status, origin)
      resolve(data)
    }
    function dataReceived(chunk) {
      size += chunk.length
      if (size > MAX_BODY) finish(413)
      else chunks.push(chunk)
    }
    function ended() {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return finish(400) }
      if (!object(body)) return finish(400)
      finish(0, body)
    }
    function closed() { finish(0) }
    const timer = setTimeout(() => finish(408), BODY_TIMEOUT)
    req.on('data', dataReceived)
    req.once('end', ended)
    req.once('close', closed)
  })
}

function createBridge({ onChange } = {}) {
  let current = null

  function status() {
    if (current?.state === 'connected') return { state: 'connected', url: current.url, title: current.title }
    return { state: current?.state || 'off' }
  }
  function changed() {
    try { onChange?.(status()) } catch { /* UI notification does not control the session. */ }
  }
  function settle(session, error, value) {
    const pending = session.pending
    if (!pending) return
    session.pending = null
    clearTimeout(pending.timer)
    pending.signal?.removeEventListener('abort', pending.abort)
    if (error) pending.reject(new Error(error))
    else pending.resolve(value)
  }
  function close(session, reason = 'Доступ к браузеру отключён.', preserveSocket) {
    if (current !== session) return
    current = null
    clearTimeout(session.pairTimer)
    clearTimeout(session.idleTimer)
    clearTimeout(session.linkTimer)
    clearTimeout(session.poll?.timer)
    session.poll = null
    settle(session, reason)
    session.rejectStart?.(new Error(reason))
    session.rejectStart = null
    session.secret = session.client = session.origin = null
    session.url = session.title = session.snapshot = null
    if (!session.server.listening) session.openController.abort()
    session.server.close(() => {})
    for (const socket of session.sockets) {
      if (socket !== preserveSocket) socket.destroy()
    }
    if (session.state !== 'off') changed()
  }
  function stop() {
    if (current) close(current)
  }
  function refreshLink(session) {
    clearTimeout(session.linkTimer)
    session.linkTimer = setTimeout(() => close(session, 'Связь с расширением браузера потеряна.'), LINK_TIMEOUT)
  }
  function refreshIdle(session) {
    clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => close(session, 'Сеанс браузера завершён по бездействию.'), IDLE_TIMEOUT)
  }
  function deliver(session) {
    const poll = session.poll
    const pending = session.pending
    if (!poll || !pending || pending.delivered) return
    clearTimeout(poll.timer)
    session.poll = null
    pending.delivered = true
    refreshLink(session)
    reply(poll.res, 200, { id: pending.id, ...pending.command }, session.origin)
  }
  function watchResponse(session, res) {
    res.once('close', () => {
      if (!res.writableFinished) close(session, 'Связь с расширением браузера потеряна.')
    })
  }

  async function handle(session, req, res) {
    if (session !== current) return errorReply(res, 410)
    if (!authorized(req, session)) return errorReply(res, 403)
    const origin = req.headers.origin
    if (req.method !== 'POST' || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || ''))
      return errorReply(res, 400, origin)
    if (!['/connect', '/next', '/result', '/disconnect'].includes(req.url)) return errorReply(res, 404, origin)
    const body = await readBody(req, res, origin)
    if (!body || session !== current) return

    if (req.url === '/connect') {
      if (session.state !== 'waiting') return errorReply(res, 409, origin)
      if (!fields(body, 'client', 'url', 'title') || !uuid(body.client) || !webUrl(body.url) || !bounded(body.title, 200))
        return errorReply(res, 400, origin)
      session.client = body.client
      session.origin = origin
      session.url = body.url
      session.title = body.title
      session.state = 'connected'
      clearTimeout(session.pairTimer)
      refreshIdle(session)
      refreshLink(session)
      watchResponse(session, res)
      reply(res, 200, { ok: true }, origin)
      changed()
      return
    }
    if (session.state !== 'connected' || session.client !== body.client || session.origin !== origin)
      return errorReply(res, 403, origin)

    if (req.url === '/disconnect') {
      if (!fields(body, 'client')) return errorReply(res, 400, origin)
      reply(res, 200, { ok: true }, origin)
      close(session, undefined, res.socket)
      return
    }
    if (req.url === '/next') {
      if (!fields(body, 'client')) return errorReply(res, 400, origin)
      if (session.poll || session.pending?.delivered) return errorReply(res, 409, origin)
      refreshLink(session)
      watchResponse(session, res)
      const timer = setTimeout(() => {
        session.poll = null
        refreshLink(session)
        reply(res, 200, {}, origin)
      }, POLL_TIMEOUT)
      session.poll = { res, timer }
      deliver(session)
      return
    }

    // Only the result of a command which was actually delivered can complete it.
    const pending = session.pending
    if (!pending?.delivered || pending.id !== body.id) return errorReply(res, 409, origin)
    const hasError = fields(body, 'client', 'id', 'error') && bounded(body.error, 1000)
    const hasValue = fields(body, 'client', 'id', 'value') && (pending.command.action === 'inspect'
      ? page(body.value)
      : fields(body.value, 'clicked') && body.value.clicked === true)
    if (!hasError && !hasValue) {
      errorReply(res, 400, origin)
      close(session, 'Расширение вернуло некорректный результат.', res.socket)
      return
    }
    refreshLink(session)
    watchResponse(session, res)
    reply(res, 200, { ok: true }, origin)
    if (hasError) {
      settle(session, 'Расширение не смогло выполнить действие. Проверьте выбранную вкладку.')
      return
    }
    if (pending.command.action === 'inspect') {
      session.snapshot = { pageId: body.value.pageId, ids: new Set(body.value.elements.map(element => element.id)) }
      session.url = body.value.url
      session.title = body.value.title
      changed()
    }
    settle(session, null, body.value)
  }

  async function start() {
    stop()
    const session = {
      state: 'off', secret: randomBytes(32).toString('base64url'), sockets: new Set(),
      openController: new AbortController(),
    }
    const server = http.createServer({ headersTimeout: BODY_TIMEOUT, requestTimeout: BODY_TIMEOUT,
      connectionsCheckingInterval: 1000 }, (req, res) => {
      handle(session, req, res).catch(() => {
        errorReply(res, 400)
        close(session, 'Связь с расширением браузера потеряна.', res.socket)
      })
    })
    session.server = server
    server.maxConnections = 32
    server.maxHeadersCount = 40
    // Bound the lifetime of header/body stalls even if their bytes arrive slowly.
    server.setTimeout(20000, socket => socket.destroy())
    server.on('connection', socket => {
      session.sockets.add(socket)
      socket.once('close', () => session.sockets.delete(socket))
    })
    server.on('error', () => close(session, 'Не удалось запустить локальное подключение браузера.'))
    current = session
    return new Promise((resolve, reject) => {
      session.rejectStart = reject
      server.once('listening', () => {
        if (current !== session) {
          server.close(() => {})
          return
        }
        session.port = server.address().port
        session.state = 'waiting'
        session.pairTimer = setTimeout(() => close(session, 'Код подключения браузера истёк.'), PAIR_TIMEOUT)
        session.rejectStart = null
        resolve(session.port + '.' + session.secret)
        changed()
      })
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true, signal: session.openController.signal })
    })
  }

  async function request(command, signal) {
    const session = current
    if (session?.state !== 'connected') throw new Error('Подключите вкладку браузера.')
    if (signal?.aborted) {
      close(session)
      throw new Error('Действие браузера отменено.')
    }
    if (session.pending) throw new Error('Браузер занят другим действием.')
    if (fields(command, 'action') && command.action === 'inspect') {
      command = { action: 'inspect' }
    } else if (fields(command, 'action', 'pageId', 'targetId') && command.action === 'click' &&
      session.snapshot?.pageId === command.pageId && session.snapshot?.ids.has(command.targetId)) {
      command = { action: 'click', pageId: command.pageId, targetId: command.targetId }
    } else throw new Error('Действие недоступно. Получите актуальный снимок страницы.')
    session.snapshot = null
    refreshIdle(session)
    return new Promise((resolve, reject) => {
      const abort = () => close(session, 'Действие браузера отменено.')
      const timer = setTimeout(() => close(session, 'Расширение браузера не ответило вовремя.'), ACTION_TIMEOUT)
      session.pending = { id: randomUUID(), command, signal, abort, timer, resolve, reject, delivered: false }
      signal?.addEventListener('abort', abort, { once: true })
      deliver(session)
    })
  }
  return { start, status, stop, request }
}

module.exports = { createBridge }

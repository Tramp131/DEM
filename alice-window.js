'use strict'
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { demAlicePage } = require('./alice-dom')

const HOME = 'https://alice.yandex.ru/'
const ERRORS = {
  login:'Алиса требует входа в аккаунт Яндекса.',
  captcha:'Алиса просит пройти проверку.',
  limit:'Достигнут лимит запросов Алисы.',
  changed:'Страница Алисы изменилась. Повторите запрос.',
  closed:'Связь с Алисой прервалась.',
  timeout:'Алиса не ответила вовремя.',
  failed:'Не удалось получить ответ Алисы.',
  empty:'Алиса вернула пустой ответ.',
  tooLong:'Запрос или ответ Алисы слишком длинный.',
  busy:'Поле запроса Алисы уже заполнено.',
}
function aliceError(code) {
  const name = Object.hasOwn(ERRORS, code) ? code : 'failed'
  return Object.assign(Error(ERRORS[name]), { code:name })
}
let clearedPartition = 'dem-alice-window'
function locationAllowed(value) {
  try {
    const url = new URL(value)
    return url.origin === 'https://alice.yandex.ru' && !url.username && !url.password
  } catch { return false }
}
function resourceAllowed(value, type) {
  try {
    const url = new URL(value)
    if (type === 'webSocket')
      return url.origin === 'wss://alice.yandex.ru' && !url.username && !url.password
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /(?:^|\.)(?:yastatic\.net|yandex\.(?:ru|net|com)|ya\.ru|yandexcloud\.net|yandexcdn\.net)$/i.test(url.hostname)
  } catch { return false }
}

// A fresh guest session has no browser account, preload or chat IPC. Only
// DEM supplies the prompt through a fixed script in an isolated world.
async function askInBackground({ WebContentsView, session }, prompt, signal, progress = () => {}) {
  signal.throwIfAborted()
  if (typeof prompt !== 'string' || !prompt.trim()) throw aliceError('empty')
  if (prompt.length > 96000) throw aliceError('tooLong')
  const partition = clearedPartition || 'dem-alice-window-' + randomUUID()
  clearedPartition = null
  const scope = session.fromPartition(partition, { cache:false })
  scope.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  scope.setPermissionCheckHandler(() => false)
  scope.setDevicePermissionHandler?.(() => false)
  const denyDownload = event => event.preventDefault()
  scope.on('will-download', denyDownload)
  scope.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.resourceType === 'mainFrame'
      ? locationAllowed(details.url) : resourceAllowed(details.url, details.resourceType)
    callback({ cancel:!allowed })
  })
  let view, timer
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  const status = message => { try { progress(message) } catch {} }

  async function collect() {
    // An unattached view needs offscreen rendering to keep the site's
    // animation frames (including Send and streamed replies) running.
    const size = { width:1160, height:800 }
    view = new WebContentsView({
      webPreferences:{
        session:scope, sandbox:true, contextIsolation:true, nodeIntegration:false,
        webviewTag:false, backgroundThrottling:false, webSecurity:true,
        offscreen:true, disableDialogs:true,
      },
    })
    view.setBounds({ x:0, y:0, ...size })
    const wc = view.webContents
    wc.setFrameRate(15)
    // Without a native window, Chromium can report a zero-size viewport.
    // Wait for a live renderer before setting its desktop layout.
    wc.on('dom-ready', () => {
      if (lifetime.aborted || wc.isDestroyed()) return
      try {
        wc.enableDeviceEmulation({
          screenPosition:'desktop', screenSize:size, viewSize:size,
          viewPosition:{ x:0, y:0 }, deviceScaleFactor:1, scale:1,
        })
      } catch { stop.abort(aliceError('failed')) }
    })
    wc.setWindowOpenHandler(() => ({ action:'deny' }))
    wc.setAudioMuted(true)
    const guard = (event, url) => { if (!locationAllowed(url)) event.preventDefault() }
    wc.on('will-navigate', guard)
    wc.on('will-redirect', guard)
    wc.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
    wc.once('render-process-gone', () => stop.abort(aliceError('closed')))
    wc.once('destroyed', () => stop.abort(aliceError('closed')))
    status('Подключаюсь к Алисе…')
    lifetime.throwIfAborted()
    try { await wc.loadURL(HOME) }
    catch { lifetime.throwIfAborted(); throw aliceError('failed') }

    let op = 'prepare'
    for (;;) {
      lifetime.throwIfAborted()
      if (wc.isLoadingMainFrame()) {
        await delay(350, null, { signal:lifetime })
        continue
      }
      if (!locationAllowed(wc.getURL())) throw aliceError('changed')
      const scripts = [{ code:'(' + demAlicePage.toString() + ')(' + JSON.stringify({op,prompt}) + ')' }]
      let result
      // Failure after the submit operation may mean that the click has already
      // happened. Terminate instead of repeating an ambiguous operation.
      try { result = await wc.executeJavaScriptInIsolatedWorld(10, scripts) }
      catch { lifetime.throwIfAborted(); throw aliceError('failed') }
      lifetime.throwIfAborted()
      if (!locationAllowed(wc.getURL())) throw aliceError('changed')
      if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 1)
        throw aliceError('failed')
      if (typeof result.error === 'string') throw aliceError(result.error)
      if (result.wait === true) {
        await delay(op === 'submit' ? 160 : 450, null, { signal:lifetime })
        continue
      }
      if (op === 'read') {
        if (typeof result.text !== 'string' || !result.text.trim()) throw aliceError('empty')
        if (result.text.length > 32000) throw aliceError('tooLong')
        return result.text
      }
      if (result.ok !== true) throw aliceError('failed')
      op = op === 'prepare' ? 'submit' : 'read'
      if (op === 'read') status('Ожидаю ответ Алисы…')
    }
  }
  let onAbort
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(lifetime.reason)
    lifetime.addEventListener('abort', onAbort, { once:true })
  })
  try {
    timer = setTimeout(() => stop.abort(aliceError('timeout')), 115000)
    return await Promise.race([cancelled, collect()])
  } finally {
    lifetime.removeEventListener('abort', onAbort)
    clearTimeout(timer)
    const wc = view?.webContents
    if (wc && !wc.isDestroyed()) wc.close({ waitForBeforeUnload:false })
    void scope.clearStorageData().then(() => {
      scope.removeListener('will-download', denyDownload)
      scope.webRequest.onBeforeRequest(null)
      clearedPartition ||= partition
    }).catch(() => { /* Retire this partition permanently. */ })
  }
}

module.exports = { askInBackground }

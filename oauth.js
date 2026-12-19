'use strict'
// The main process owns the callback and credentials. Only the system browser
// and fixed hosts participate. No webview, cookies, or provider passwords.
const crypto = require('node:crypto')
const http = require('node:http')
const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const router = 'https://openrouter.ai'
const initialClient = 'dynamic_agent_client'
const random = () => crypto.randomBytes(32).toString('base64url')
const scope =
  'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const terminalRefreshErrors = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
])
const authError = () => Error('Вход не подтверждён. Повторите авторизацию.')
const expiredError = () =>
  Object.assign(Error('Нужно снова войти в ChatGPT через «Подключения».'), {
    expired: true,
  })
function parseSegment(s) {
  try {
    return JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
  } catch {
    throw authError()
  }
}
async function publicResponse(url, init = {}, signal, refreshing = false) {
  let r
  try {
    r = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([
        AbortSignal.timeout(20000),
        ...(signal ? [signal] : []),
      ]),
    })
  } catch {
    throw Error(
      'Не удалось связаться с ' +
        new URL(url).hostname +
        '. Проверьте соединение и повторите вход.',
    )
  }
  if (!r.ok) {
    if (refreshing && [400, 401, 403].includes(r.status)) {
      const body = await r.json().catch(() => null)
      const code =
        typeof body?.error === 'string' ? body.error : body?.error?.code
      if (terminalRefreshErrors.has(code)) throw expiredError()
    }
    throw Error(
      'Сервис авторизации вернул HTTP ' + r.status + '. Повторите попытку.',
    )
  }
  try {
    return await r.json()
  } catch {
    throw authError()
  }
}
async function verifyIdToken(jwt, clientId, nonce, signal) {
  const [head, payload, sig, ...extra] = String(jwt).split('.')
  if (!head || !payload || !sig || extra.length) throw authError()
  const header = parseSegment(head)
  if (header?.alg !== 'RS256' || !header.kid || header.crit) throw authError()
  const jwks = await publicResponse(
    issuer + '/.well-known/jwks.json',
    {},
    signal,
  )
  const key = jwks.keys?.find(
    (k) =>
      k.kid === header.kid &&
      k.kty === 'RSA' &&
      (!k.use || k.use === 'sig') &&
      (!k.alg || k.alg === 'RS256'),
  )
  if (
    !key ||
    !crypto.verify(
      'RSA-SHA256',
      Buffer.from(head + '.' + payload),
      crypto.createPublicKey({ key, format: 'jwk' }),
      Buffer.from(sig, 'base64url'),
    )
  )
    throw authError()
  const identity = parseSegment(payload)
  const aud = [identity?.aud].flat()
  const now = Math.floor(Date.now() / 1000)
  if (
    identity?.iss !== issuer ||
    !aud.includes(clientId) ||
    ((aud.length > 1 || identity.azp) && identity.azp !== clientId) ||
    typeof identity.sub !== 'string' ||
    !identity.sub ||
    !Number.isFinite(identity.exp) ||
    identity.exp <= now ||
    identity.nbf > now + 60 ||
    identity.iat > now + 60 ||
    (nonce && identity.nonce !== nonce)
  )
    throw authError()
  return identity
}

async function chatgptToken(params, previous, nonce, signal) {
  const data = await publicResponse(
    issuer + '/api/accounts/oauth/token',
    {
      method: 'POST',
      body: new URLSearchParams({ ...params, resource }),
    },
    signal,
    params.grant_type === 'refresh_token',
  )
  const scopes =
    typeof data.scope === 'string'
      ? data.scope.split(/\s+/)
      : nonce
        ? []
        : previous?.scopes
  const claims =
    nonce || data.id_token
      ? await verifyIdToken(data.id_token, params.client_id, nonce, signal)
      : null
  if (
    previous &&
    (previous.clientId !== params.client_id ||
      (claims && previous.subject !== claims.sub))
  )
    throw Error('Выбран другой аккаунт. Добавьте его как новое подключение.')
  const identity = {
    subject: claims?.sub || previous?.subject,
    clientId: params.client_id,
  }
  if (
    !scopes?.includes('chatgpt.tokens.use.direct') ||
    !scopes.includes('resource.invoke')
  ) {
    if (!identity.subject) throw authError()
    return { ...identity, planDisabled: true }
  }
  if (
    !data.access_token ||
    data.token_type?.toLowerCase() !== 'bearer' ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  )
    throw authError()
  return {
    ...identity,
    idToken: data.id_token || previous?.idToken,
    access: data.access_token,
    expires: Date.now() + data.expires_in * 1000,
    refresh: data.refresh_token || (!nonce && previous?.refresh) || '',
    scopes,
  }
}
async function renew(record) {
  if (!record?.refresh || !record.clientId) throw expiredError()
  return chatgptToken(
    {
      grant_type: 'refresh_token',
      client_id: record.clientId,
      refresh_token: record.refresh,
    },
    record,
  )
}
async function revoke(record) {
  if (!record.refresh) return true
  let endpoint
  for (let i = 0; i < 2; i++) {
    try {
      if (!endpoint) {
        const discovery = await fetch(
          issuer + '/.well-known/openid-configuration',
          {
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          },
        )
        if (!discovery.ok) {
          if (discovery.status < 500) return false
          throw Error('OpenID discovery unavailable')
        }
        const document = await discovery.json().catch(() => null)
        if (typeof document?.revocation_endpoint !== 'string') return false
        endpoint = URL.parse(document.revocation_endpoint)
        if (
          endpoint?.origin !== issuer ||
          endpoint.username ||
          endpoint.password ||
          endpoint.hash
        )
          return false
      }
      const r = await fetch(endpoint.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({
          client_id: record.clientId,
          token: record.refresh,
          token_type_hint: 'refresh_token',
        }),
      })
      if (r.status === 200) return true
      if (r.status < 500) return false
    } catch {}
    if (!i) await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

function begin({ kind, open, hostId, previous, signal }) {
  if (kind !== 'chatgpt' && kind !== 'router')
    throw Error('Неизвестный способ входа')
  const direct = kind === 'chatgpt'
  const state = random(),
    nonce = random(),
    verifier = random()
  const challenge = crypto
    .createHash('sha256')
    .update(verifier)
    .digest('base64url')
  const path = direct ? '/auth/callback' : '/dem/' + random()
  return new Promise((resolve, reject) => {
    let settled = false,
      used = false,
      callback
    const server = http.createServer(
      { requestTimeout: 12000, headersTimeout: 8000 },
      async (req, res) => {
        const reply = (status, message) => {
          if (res.destroyed) return
          res.writeHead(status, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy':
              "default-src 'none'; frame-ancestors 'none'",
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            Connection: 'close',
          })
          res.end(
            '<!doctype html><html lang="ru"><title>DEM</title><h2>DEM</h2><p>' +
              message +
              '</p></html>',
          )
        }
        if (
          !callback ||
          req.method !== 'GET' ||
          req.headers.host !== callback.host ||
          !req.url.startsWith('/')
        )
          return reply(404, 'Страница не найдена')
        let u
        try {
          u = new URL(req.url, callback)
        } catch {
          return reply(400, 'Ошибка запроса')
        }
        if (
          u.origin !== callback.origin ||
          u.pathname !== path ||
          used ||
          settled
        )
          return reply(404, 'Страница не найдена')
        const q = u.searchParams
        if (!direct && q.has('error') && !q.has('state')) {
          reply(400, 'Вход отменён. Вернитесь в DEM.')
          return finish(Error('Вход отменён.'))
        }
        if (q.getAll('state').length !== 1 || q.get('state') !== state)
          return reply(400, 'Неизвестная попытка входа.')
        used = true
        try {
          if (q.has('error'))
            throw Error('Авторизация отклонена. Подключение не изменилось.')
          const code = q.get('code')
          if (!code || q.getAll('code').length !== 1) throw authError()
          let record
          if (direct) {
            const clientId = q.get('client_id') || previous?.clientId
            if (
              !clientId ||
              clientId === initialClient ||
              q.getAll('client_id').length > 1 ||
              (previous && clientId !== previous.clientId)
            )
              throw authError()
            record = await chatgptToken(
              {
                grant_type: 'authorization_code',
                client_id: clientId,
                code,
                code_verifier: verifier,
                redirect_uri: callback.href,
              },
              previous,
              nonce,
              signal,
            )
          } else {
            const data = await publicResponse(
              router + '/api/v1/auth/keys',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  code,
                  code_verifier: verifier,
                  code_challenge_method: 'S256',
                }),
              },
              signal,
            )
            if (typeof data.key !== 'string' || !data.key.trim())
              throw authError()
            record = { access: data.key }
          }
          reply(
            200,
            record.planDisabled
              ? 'Вход подтверждён. Использование плана ChatGPT не разрешено. Вернитесь в DEM.'
              : 'Авторизация подтверждена. Вернитесь в DEM для выбора модели. Эту вкладку можно закрыть.',
          )
          finish(null, record)
        } catch (err) {
          reply(400, 'Не удалось завершить вход. Вернитесь в DEM.')
          finish(err)
        }
      },
    )
    function finish(err, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      server.close()
      if (err) server.closeAllConnections()
      if (err) reject(err)
      else resolve(value)
    }
    const cancel = () => finish(Error('Вход отменён.'))
    const timer = setTimeout(
      () => finish(Error('Время ожидания входа истекло. Попробуйте ещё раз.')),
      300000,
    )
    if (signal?.aborted) return cancel()
    signal?.addEventListener('abort', cancel, { once: true })
    server.on('error', () =>
      finish(
        Error('Не удалось открыть локальный порт для возврата после входа.'),
      ),
    )
    server.listen(0, '127.0.0.1', async () => {
      if (settled) {
        server.close()
        return
      }
      callback = new URL('http://127.0.0.1:' + server.address().port + path)
      const target = new URL(
        direct ? issuer + '/api/accounts/authorize' : router + '/auth',
      )
      const base = {
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }
      target.search = new URLSearchParams(
        direct
          ? {
              ...base,
              client_id: previous?.clientId || initialClient,
              ...(previous ? {} : { agent_name_hint: 'DEM' }),
              ext_agent_host_id: hostId,
              nonce,
              scope,
              resource,
              response_type: 'code',
              redirect_uri: callback.href,
            }
          : { ...base, callback_url: callback.href, key_label: 'DEM' },
      )
      if (direct && previous?.planDisabled)
        target.searchParams.set('prompt', 'consent')
      if (
        direct &&
        previous?.idToken &&
        target.href.length + previous.idToken.length < 1950
      )
        target.searchParams.set('id_token_hint', previous.idToken)
      try {
        await open(target.href)
      } catch {
        finish(Error('Не удалось открыть системный браузер.'))
      }
    })
  })
}
module.exports = { begin, renew, revoke }

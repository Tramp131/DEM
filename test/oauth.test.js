'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const oauth = require('../oauth')

const issuer = 'https://auth.openai.com'
const router = 'https://openrouter.ai'
const scope =
  'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const jwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: 'test-key',
  use: 'sig',
  alg: 'RS256',
}

function jwt(clientId, nonce, sub = 'test-subject') {
  const enc = (value) =>
    Buffer.from(JSON.stringify(value)).toString('base64url')
  const head = enc({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })
  const payload = enc({
    iss: issuer,
    aud: clientId,
    sub,
    nonce,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  })
  const data = head + '.' + payload
  return (
    data +
    '.' +
    crypto
      .sign('RSA-SHA256', Buffer.from(data), privateKey)
      .toString('base64url')
  )
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function installFetch(t, handler) {
  const original = global.fetch
  global.fetch = async (input, init) => {
    const url = String(input)
    if (!url.startsWith(issuer + '/') && !url.startsWith(router + '/'))
      throw Error('Test blocked unexpected network access')
    return handler(url, init)
  }
  t.after(() => {
    global.fetch = original
  })
}

async function callbackTo(url, query) {
  const target = new URL(url)
  assert.equal(target.hostname, '127.0.0.1')
  const callback = new URL(target.href)
  callback.search = new URLSearchParams(query)
  return new Promise((resolve, reject) => {
    http
      .get(callback, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      .on('error', reject)
  })
}

async function launch(t, opts) {
  let auth
  const controller = opts.signal ? null : new AbortController()
  const signal = opts.signal || controller.signal
  const result = oauth.begin({
    ...opts,
    signal,
    open: async (url) => {
      auth = new URL(url)
    },
  })
  t.after(() => {
    if (controller && !controller.signal.aborted) controller.abort()
  })
  for (let i = 0; !auth && i < 100; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(auth, 'OAuth authorization URL was opened')
  return { auth, result }
}

test(
  'ChatGPT dynamic client, RS256/nonce/scopes, repeat sign-in, refresh and revoke',
  { concurrency: false },
  async (t) => {
    const calls = []
    installFetch(t, async (url, init) => {
      calls.push({ url, init })
      if (url === issuer + '/.well-known/jwks.json')
        return json({ keys: [jwk] })
      if (url === issuer + '/api/accounts/oauth/token') {
        const body = new URLSearchParams(init.body)
        if (body.get('grant_type') === 'refresh_token')
          return json({
            access_token: 'fresh-test-access',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rotated-test-refresh',
            scope,
          })
        const clientId = body.get('client_id')
        assert.equal(clientId, 'issued-client-id')
        const auth = currentAuth
        assert.equal(
          body.get('code_verifier') &&
            crypto
              .createHash('sha256')
              .update(body.get('code_verifier'))
              .digest('base64url'),
          auth.searchParams.get('code_challenge'),
        )
        assert.equal(
          body.get('redirect_uri'),
          auth.searchParams.get('redirect_uri'),
        )
        assert.equal(body.get('resource'), 'https://api.openai.com/v1')
        return json({
          access_token: 'test-access-token',
          refresh_token: 'test-refresh-token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope,
          id_token: jwt(clientId, auth.searchParams.get('nonce')),
        })
      }
      if (url === issuer + '/.well-known/openid-configuration')
        return json({ revocation_endpoint: issuer + '/sessions/revoke' })
      if (url === issuer + '/sessions/revoke')
        return new Response('', { status: 200 })
      throw Error('Unexpected mocked endpoint')
    })

    let currentAuth
    const first = await launch(t, {
      kind: 'chatgpt',
      hostId: 'urn:uuid:test-host',
    })
    currentAuth = first.auth
    assert.equal(first.auth.origin, issuer)
    assert.equal(first.auth.pathname, '/api/accounts/authorize')
    assert.equal(
      first.auth.searchParams.get('client_id'),
      'dynamic_agent_client',
    )
    assert.equal(first.auth.searchParams.get('scope'), scope)
    assert.equal(first.auth.searchParams.get('response_type'), 'code')
    assert.equal(first.auth.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(
      first.auth.searchParams.get('ext_agent_host_id'),
      'urn:uuid:test-host',
    )
    const redirect = first.auth.searchParams.get('redirect_uri')
    assert.equal(
      await callbackTo(redirect, {
        code: 'fake-code',
        state: first.auth.searchParams.get('state'),
        client_id: 'issued-client-id',
      }),
      200,
    )
    const record = await first.result
    assert.deepEqual(
      {
        subject: record.subject,
        clientId: record.clientId,
        scopes: record.scopes,
      },
      {
        subject: 'test-subject',
        clientId: 'issued-client-id',
        scopes: scope.split(' '),
      },
    )
    assert.equal(record.access, 'test-access-token')

    const second = await launch(t, {
      kind: 'chatgpt',
      hostId: 'urn:uuid:test-host',
      previous: record,
    })
    currentAuth = second.auth
    assert.equal(second.auth.searchParams.get('client_id'), 'issued-client-id')
    assert.equal(second.auth.searchParams.get('id_token_hint'), record.idToken)
    assert.equal(
      await callbackTo(second.auth.searchParams.get('redirect_uri'), {
        code: 'second-code',
        state: second.auth.searchParams.get('state'),
      }),
      200,
    )
    const repeated = await second.result
    assert.equal(repeated.subject, record.subject)
    assert.equal(repeated.clientId, record.clientId)

    const renewed = await oauth.renew(record)
    assert.equal(renewed.access, 'fresh-test-access')
    assert.equal(renewed.refresh, 'rotated-test-refresh')
    assert.equal(await oauth.revoke(renewed), true)
    const revocation = calls.find((x) => x.url === issuer + '/sessions/revoke')
    assert.equal(revocation.init.method, 'POST')
    assert.equal(revocation.init.redirect, 'error')
    assert.deepEqual(Object.fromEntries(revocation.init.body), {
      client_id: 'issued-client-id',
      token: 'rotated-test-refresh',
      token_type_hint: 'refresh_token',
    })
  },
)

test(
  'ChatGPT requires a valid RS256 signature and nonce even if plan usage is disabled',
  { concurrency: false },
  async (t) => {
    installFetch(t, async (url, init) => {
      if (url === issuer + '/api/accounts/oauth/token') {
        const body = new URLSearchParams(init.body)
        const auth = currentAuth
        const broken = jwt(
          body.get('client_id'),
          auth.searchParams.get('nonce'),
        ).split('.')
        broken[2] = Buffer.from('not-a-signature').toString('base64url')
        return json({ scope: 'openid profile', id_token: broken.join('.') })
      }
      if (url === issuer + '/.well-known/jwks.json')
        return json({ keys: [jwk] })
      throw Error('Unexpected mocked endpoint')
    })
    let currentAuth
    const invalid = await launch(t, {
      kind: 'chatgpt',
      hostId: 'urn:uuid:invalid',
    })
    currentAuth = invalid.auth
    const fail = callbackTo(invalid.auth.searchParams.get('redirect_uri'), {
      code: 'fake',
      client_id: 'issued-client-id',
      state: invalid.auth.searchParams.get('state'),
    })
    await assert.rejects(invalid.result, /Вход не подтверждён/)
    assert.equal(await fail, 400)

    const wrongNonce = await launch(t, {
      kind: 'chatgpt',
      hostId: 'urn:uuid:nonce',
    })
    currentAuth = wrongNonce.auth
    global.fetch = async (url, init) => {
      if (url === issuer + '/api/accounts/oauth/token') {
        const body = new URLSearchParams(init.body)
        return json({
          access_token: 'test',
          token_type: 'Bearer',
          expires_in: 3600,
          scope,
          id_token: jwt(body.get('client_id'), 'wrong-nonce'),
        })
      }
      if (url === issuer + '/.well-known/jwks.json')
        return json({ keys: [jwk] })
      throw Error('Unexpected mocked endpoint')
    }
    const badNonceCallback = callbackTo(
      wrongNonce.auth.searchParams.get('redirect_uri'),
      {
        code: 'fake',
        client_id: 'issued-client-id',
        state: wrongNonce.auth.searchParams.get('state'),
      },
    )
    await assert.rejects(wrongNonce.result, /Вход не подтверждён/)
    assert.equal(await badNonceCallback, 400)
  },
)

test('ChatGPT keeps validated identity if either plan scope is missing', async (t) => {
  let granted, currentAuth
  installFetch(t, async (url, init) => {
    if (url === issuer + '/.well-known/jwks.json') return json({ keys: [jwk] })
    if (url === issuer + '/api/accounts/oauth/token')
      return json({
        access_token: 'unused-access',
        refresh_token: 'unused-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: granted,
        id_token: jwt(
          init.body.get('client_id'),
          currentAuth.searchParams.get('nonce'),
        ),
      })
    throw Error('Unexpected mocked endpoint')
  })
  let previous
  for (granted of [
    'openid profile resource.invoke',
    'openid profile chatgpt.tokens.use.direct',
    undefined,
  ]) {
    const flow = await launch(t, {
      kind: 'chatgpt',
      hostId: 'urn:uuid:scope',
      previous,
    })
    currentAuth = flow.auth
    if (previous) {
      assert.equal(flow.auth.searchParams.get('client_id'), previous.clientId)
      assert.equal(flow.auth.searchParams.get('prompt'), 'consent')
      assert.equal(flow.auth.searchParams.get('id_token_hint'), null)
    }
    assert.equal(
      await callbackTo(flow.auth.searchParams.get('redirect_uri'), {
        code: 'fake',
        client_id: 'issued-client-id',
        state: flow.auth.searchParams.get('state'),
      }),
      200,
    )
    previous = await flow.result
    assert.deepEqual(previous, {
      clientId: 'issued-client-id',
      subject: 'test-subject',
      planDisabled: true,
    })
  }
})

test('ChatGPT flags only terminal refresh errors and discards credentials on reduced scope', async (t) => {
  let status, error, networkFailure
  installFetch(t, async (url, init) => {
    assert.equal(url, issuer + '/api/accounts/oauth/token')
    assert.equal(init.body.get('grant_type'), 'refresh_token')
    assert.equal(init.body.has('scope'), false)
    if (networkFailure) throw Error('Fake network failure')
    return status === 200
      ? json({ scope: 'openid profile' })
      : json({ error, error_description: 'sensitive details' }, status)
  })
  const record = {
    clientId: 'issued-client-id',
    subject: 'test-subject',
    refresh: 'fake-refresh',
    scopes: scope.split(' '),
  }
  status = 400
  for (error of [
    'invalid_grant',
    'invalid_refresh_token',
    { code: 'refresh_token_reused' },
  ]) {
    await assert.rejects(
      oauth.renew(record),
      (e) => e.expired === true && !e.message.includes('sensitive details'),
    )
  }
  error = 'invalid_client'
  await assert.rejects(oauth.renew(record), (e) => !e.expired)
  status = 503
  error = 'invalid_grant'
  await assert.rejects(oauth.renew(record), (e) => !e.expired)
  networkFailure = true
  await assert.rejects(oauth.renew(record), (e) => !e.expired)
  networkFailure = false
  status = 200
  assert.deepEqual(await oauth.renew(record), {
    clientId: record.clientId,
    subject: record.subject,
    planDisabled: true,
  })
})

test('ChatGPT never sends a refresh token to an untrusted discovery endpoint', async (t) => {
  const calls = []
  let endpoint
  installFetch(t, async (url, init) => {
    calls.push({ url, init })
    return json({ revocation_endpoint: endpoint })
  })
  const record = { clientId: 'issued-client-id', refresh: 'fake-refresh' }
  for (endpoint of [
    'https://outside.example/revoke',
    'http://auth.openai.com/revoke',
    'https://user@auth.openai.com/revoke',
  ])
    assert.equal(await oauth.revoke(record), false)
  assert.equal(calls.length, 3)
  for (const { url, init } of calls) {
    assert.equal(url, issuer + '/.well-known/openid-configuration')
    assert.equal(init.redirect, 'error')
    assert.equal(init.body, undefined)
  }
})

test(
  'OpenRouter PKCE success and OAuth denial',
  { concurrency: false },
  async (t) => {
    let exchange
    installFetch(t, async (url, init) => {
      assert.equal(url, router + '/api/v1/auth/keys')
      exchange = JSON.parse(init.body)
      return json({ key: 'test-openrouter-key' })
    })
    const flow = await launch(t, { kind: 'router' })
    assert.equal(flow.auth.origin, router)
    assert.equal(flow.auth.pathname, '/auth')
    assert.equal(flow.auth.searchParams.get('code_challenge_method'), 'S256')
    const callback = flow.auth.searchParams.get('callback_url')
    assert.equal(
      await callbackTo(callback, {
        code: 'fake-router-code',
        state: flow.auth.searchParams.get('state'),
      }),
      200,
    )
    assert.deepEqual(await flow.result, { access: 'test-openrouter-key' })
    assert.equal(exchange.code, 'fake-router-code')
    assert.equal(exchange.code_challenge_method, 'S256')
    assert.ok(exchange.code_verifier)
    assert.equal(
      crypto
        .createHash('sha256')
        .update(exchange.code_verifier)
        .digest('base64url'),
      flow.auth.searchParams.get('code_challenge'),
    )

    const cancelled = await launch(t, { kind: 'router' })
    const cancellation = callbackTo(
      cancelled.auth.searchParams.get('callback_url'),
      { error: 'access_denied' },
    )
    await assert.rejects(cancelled.result, /Вход отменён/)
    assert.equal(await cancellation, 400)

    const denied = await launch(t, { kind: 'router' })
    const failed = callbackTo(denied.auth.searchParams.get('callback_url'), {
      error: 'access_denied',
      state: denied.auth.searchParams.get('state'),
    })
    await assert.rejects(denied.result, /Авторизация отклонена/)
    assert.equal(await failed, 400)
  },
)

test(
  'loopback cancellation and wrong state do not authorize a connection',
  { concurrency: false },
  async (t) => {
    installFetch(t, async () => {
      throw Error('Unexpected network request')
    })
    const abort = new AbortController()
    const cancelled = await launch(t, { kind: 'router', signal: abort.signal })
    abort.abort()
    await assert.rejects(cancelled.result, /Вход отменён/)

    const wrong = await launch(t, { kind: 'chatgpt', hostId: 'urn:uuid:wrong' })
    assert.equal(
      await callbackTo(wrong.auth.searchParams.get('redirect_uri'), {
        code: 'fake',
        client_id: 'issued-client-id',
        state: 'wrong-state',
      }),
      400,
    )
    // The flow has no controller in this case; an OAuth denial safely closes the local listener.
    const denied = callbackTo(wrong.auth.searchParams.get('redirect_uri'), {
      error: 'access_denied',
      state: wrong.auth.searchParams.get('state'),
    })
    await assert.rejects(wrong.result, /Авторизация отклонена/)
    assert.equal(await denied, 400)
  },
)

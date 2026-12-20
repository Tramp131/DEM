'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createAccounts, presets } = require('../accounts')
const oauth = require('../oauth')

const fakeKey = 'fixture-api-key'
const fakeSession = {
  access: 'fixture-access',
  refresh: 'fixture-refresh',
  expires: Date.now() + 3600000,
  clientId: 'fixture-client',
  subject: 'fixture-subject',
}
const draft = {
  type: 'openai',
  url: 'https://proxy.example/gateway',
  name: '',
  key: '',
  model: 'test-model',
  models: [],
}

function fixture(initial = [], options = {}) {
  let saved = structuredClone(initial)
  const opened = []
  const writes = []
  const safeStorage = {
    isEncryptionAvailable: () => options.storageAvailable ?? true,
    encryptString: (value) => Buffer.from('mock-storage:' + value),
    decryptString: (bytes) => {
      const value = bytes.toString()
      assert.match(value, /^mock-storage:/)
      return value.slice('mock-storage:'.length)
    },
  }
  const accounts = createAccounts({
    safeStorage,
    open: (url) => opened.push(url),
    read: () => structuredClone(saved),
    write: (profiles) => {
      saved = structuredClone(profiles)
      writes.push(saved)
    },
    getHost: () => 'fixture-host',
  })
  return {
    accounts,
    opened,
    writes,
    saved: () => structuredClone(saved),
    credential: (cipher) =>
      safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  }
}

function fetchFixture(t, response) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), ...options })
    return response(String(url), options)
  })
  return calls
}

function chatgptModels(...entries) {
  return Response.json({
    models: entries.map(([slug, display_name, visibility = 'list']) => ({
      slug,
      display_name,
      visibility,
    })),
  })
}

test('all provider presets use their fixed API type, URL and credentials', async (t) => {
  const entries = [
    ['openai', 'openai', 'https://api.openai.com/v1', 'gpt-4.1-mini'],
    [
      'claude',
      'anthropic',
      'https://api.anthropic.com/v1',
      'claude-sonnet-4-6',
    ],
    [
      'gemini',
      'openai',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'gemini-2.5-flash',
    ],
    ['glm', 'openai', 'https://api.z.ai/api/paas/v4', 'glm-4.7'],
    ['deepseek', 'openai', 'https://api.deepseek.com/v1', 'deepseek-v4-pro'],
  ]
  const { accounts, saved, credential } = fixture()
  const calls = fetchFixture(t, (url) => {
    const model = entries.find((entry) => url === entry[2] + '/models')?.[3]
    return Response.json({
      data: [{ id: 'text-embedding-test' }, { id: model }],
    })
  })
  assert.deepEqual(
    presets.map(({ id }) => id).sort(),
    entries.map(([id]) => id).sort(),
  )
  for (const [preset, type, url, model] of entries) {
    const data = {
      ...draft,
      preset,
      type: 'ollama',
      url: 'https://other.example',
      key: ' ' + fakeKey + ' ',
      model,
    }
    assert.deepEqual(await accounts.probe(data), [model])
    const call = calls.at(-1)
    assert.equal(call.url, url + '/models')
    assert.equal(call.method, 'GET')
    assert.equal(call.redirect, 'error')
    if (type === 'anthropic') {
      assert.equal(call.headers['x-api-key'], fakeKey)
      assert.equal(call.headers.Authorization, undefined)
    } else {
      assert.equal(call.headers.Authorization, 'Bearer ' + fakeKey)
      assert.equal(call.headers['x-api-key'], undefined)
    }
    const [profile] = accounts.store({ ...data, models: [model] })
    assert.deepEqual(
      {
        preset: profile.preset,
        type: profile.type,
        url: profile.url,
        model: profile.model,
        models: profile.models,
      },
      { preset, type, url, model, models: [model] },
    )
    assert.equal(profile.hasKey, true)
    assert.equal(profile.key, undefined)
    assert.equal(profile.cipher, undefined)
    assert.equal(saved()[0].key, undefined)
    assert.equal(credential(saved()[0].cipher), fakeKey)
    assert.equal((await accounts.active(profile.id)).key, fakeKey)
  }
  assert.equal(calls.length, entries.length)
})

test('a saved API key stays bound to its normalized endpoint and transport', async (t) => {
  const { accounts, saved } = fixture()
  const calls = fetchFixture(t, () =>
    Response.json({
      data: [{ id: draft.model }],
      models: [{ name: draft.model }],
    }),
  )
  const [{ id }] = accounts.store({ ...draft, key: fakeKey })
  await accounts.probe({ ...draft, id, url: draft.url + '/' })
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer ' + fakeKey)
  await accounts.probe({ ...draft, id, url: 'https://other.example/v1' })
  assert.equal(calls.at(-1).headers.Authorization, undefined)
  await accounts.probe({ ...draft, id, type: 'ollama' })
  assert.equal(calls.at(-1).headers.Authorization, undefined)
  await assert.rejects(
    accounts.probe({
      ...draft,
      id,
      url: 'http://other.example',
      key: fakeKey,
    }),
    /HTTPS/,
  )
  assert.equal(calls.length, 3)
  accounts.store({ ...draft, id, url: 'https://other.example/v1' })
  assert.equal((await accounts.active(id)).key, '')
  assert.equal(saved()[0].cipher, undefined)
})

test('browser-native navigation accepts only known account destinations', () => {
  const { accounts, opened } = fixture()
  const allowed = presets.map(({ id, keys }) => [id, keys])
  allowed.push(['router', 'https://openrouter.ai/settings/keys'])
  allowed.push(['usage', 'https://chatgpt.com/settings/usage'])
  for (const [id] of allowed) accounts.browser(id)
  for (const id of ['javascript:alert(1)', 'https://example.test', '__proto__'])
    assert.throws(() => accounts.browser(id), /кабинет/i)
  assert.deepEqual(
    opened,
    allowed.map(([, url]) => url),
  )
})

test('storage failure blocks persistence and OAuth, and clearKey drops a stored API key', async (t) => {
  const blocked = fixture([], { storageAvailable: false })
  const begin = t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  assert.throws(
    () => blocked.accounts.store({ ...draft, key: fakeKey }),
    /хранилище/i,
  )
  await assert.rejects(
    blocked.accounts.login({ kind: 'chatgpt' }),
    /хранилище/i,
  )
  assert.equal(begin.mock.callCount(), 0)
  assert.equal(blocked.writes.length, 0)

  const { accounts, saved } = fixture()
  const [{ id }] = accounts.store({ ...draft, key: fakeKey })
  const [profile] = accounts.store({ ...draft, id, clearKey: true })
  assert.equal(profile.hasKey, false)
  assert.equal(saved()[0].cipher, undefined)
  assert.equal((await accounts.active(id)).key, '')
})

test('ChatGPT stores the session before catalog discovery and blocks URL edits', async (t) => {
  const { accounts, saved, credential } = fixture()
  const begin = t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  let storedBeforeCatalog
  const calls = fetchFixture(t, () => {
    storedBeforeCatalog = saved()[0]
    return chatgptModels(
      ['test-live', 'Test model'],
      ['test-secret', 'Hidden', 'hidden'],
    )
  })
  const { id, profiles, error } = await accounts.login({ kind: 'chatgpt' })
  assert.equal(error, undefined)
  assert.equal(begin.mock.calls[0].arguments[0].hostId, 'fixture-host')
  assert.equal(storedBeforeCatalog.id, id)
  assert.deepEqual(
    JSON.parse(credential(storedBeforeCatalog.cipher)),
    fakeSession,
  )
  assert.equal(profiles[0].type, 'responses')
  assert.equal(profiles[0].auth, 'chatgpt')
  assert.equal(profiles[0].url, 'https://api.openai.com/v1')
  assert.equal(profiles[0].cipher, undefined)
  assert.equal(profiles[0].hasKey, true)
  assert.deepEqual(profiles[0].models, ['test-live'])
  assert.deepEqual(profiles[0].labels, { 'test-live': 'Test model' })
  assert.equal(calls[0].url, 'https://api.openai.com/v1/models')
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + fakeSession.access)
  assert.throws(() => accounts.store({ ...draft, id }), /Изменение адреса/i)
  await assert.rejects(accounts.probe({ ...draft, id }), /Изменение адреса/i)
  await assert.rejects(accounts.login({ id, kind: 'router' }), /тип аккаунта/i)
  const altered = fixture([{ ...saved()[0], url: 'https://other.example/v1' }])
  await assert.rejects(altered.accounts.active(id), /Войдите снова/i)
  assert.equal(calls.length, 1)
  assert.equal(begin.mock.callCount(), 1)
})

test('ChatGPT renews expired access, persists rotation and signs out while retaining identity', async (t) => {
  const { accounts, saved, credential } = fixture()
  const initial = { ...fakeSession, expires: 0 }
  const rotated = {
    ...fakeSession,
    access: 'fixture-access-rotated',
    refresh: 'fixture-refresh-rotated',
  }
  const begin = t.mock.method(oauth, 'begin', async () => initial)
  const renew = t.mock.method(oauth, 'renew', async () => rotated)
  const revoke = t.mock.method(oauth, 'revoke', async () => false)
  const calls = fetchFixture(t, () =>
    chatgptModels(['test-live', 'Test model']),
  )
  const { id } = await accounts.login({ kind: 'chatgpt' })
  await accounts.reload(id)
  assert.equal(renew.mock.callCount(), 1)
  assert.deepEqual(renew.mock.calls[0].arguments[0], initial)
  assert.equal(calls.at(-1).headers.Authorization, 'Bearer ' + rotated.access)
  assert.deepEqual(JSON.parse(credential(saved()[0].cipher)), rotated)
  assert.equal((await accounts.active(id)).key, rotated.access)
  assert.equal(renew.mock.callCount(), 1)

  const { profiles, warning } = await accounts.remove({ id, signOut: true })
  assert.match(warning, /Отзыв на сервере не подтверждён/)
  assert.deepEqual(revoke.mock.calls[0].arguments[0], rotated)
  assert.equal(profiles[0].id, id)
  assert.equal(profiles[0].signedOut, true)
  assert.equal(profiles[0].hasKey, false)
  assert.deepEqual(profiles[0].models, [])
  assert.deepEqual(JSON.parse(credential(saved()[0].cipher)), {
    clientId: fakeSession.clientId,
    subject: fakeSession.subject,
  })
  await assert.rejects(accounts.active(id), /Войдите снова/i)
  const signedIn = await accounts.login({ id, kind: 'chatgpt' })
  assert.equal(signedIn.id, id)
  assert.equal(signedIn.profiles[0].hasKey, true)
  assert.deepEqual(begin.mock.calls[1].arguments[0].previous, {
    clientId: fakeSession.clientId,
    subject: fakeSession.subject,
  })
})

test('OpenRouter saves a usable credential when its catalog is unavailable and then reloads', async (t) => {
  const { accounts, saved, credential } = fixture()
  const record = { access: 'fixture-router-key' }
  const begin = t.mock.method(oauth, 'begin', async () => record)
  const revoke = t.mock.method(oauth, 'revoke', async () => true)
  let data
  const calls = fetchFixture(t, () =>
    data ? Response.json({ data }) : new Response(null, { status: 503 }),
  )
  const { id, profiles, error } = await accounts.login({ kind: 'router' })
  assert.match(error, /HTTP 503/)
  assert.equal(begin.mock.calls[0].arguments[0].hostId, undefined)
  assert.equal(profiles[0].hasKey, true)
  assert.deepEqual(profiles[0].models, [])
  assert.deepEqual(JSON.parse(credential(saved()[0].cipher)), record)
  assert.equal((await accounts.active(id)).key, record.access)

  data = [
    { id: 'openai/gpt-5.2' },
    { id: 'openai/gpt-5.10' },
    { id: 'anthropic/claude-test' },
    { id: 'google/gemini-test' },
    { id: 'z-ai/glm-test' },
    { id: 'deepseek/deepseek-test' },
    { id: 'openai/gpt-5-audio' },
    { id: 'google/gemini-test:free' },
    { id: 'unrelated/model' },
  ]
  const [reloaded] = await accounts.reload(id)
  assert.deepEqual(reloaded.models, [
    'openai/gpt-5.10',
    'openai/gpt-5.2',
    'anthropic/claude-test',
    'google/gemini-test',
    'z-ai/glm-test',
    'deepseek/deepseek-test',
  ])
  assert.equal(reloaded.model, 'openai/gpt-5.10')
  data = [{ id: 'unrelated/model' }]
  await assert.rejects(accounts.reload(id), /нет доступных моделей/i)
  assert.deepEqual(accounts.visible(), [reloaded])
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.equal(call.url, 'https://openrouter.ai/api/v1/models')
    assert.equal(call.headers.Authorization, 'Bearer ' + record.access)
  }
  assert.deepEqual((await accounts.remove({ id, signOut: true })).profiles, [])
  assert.equal(revoke.mock.callCount(), 0)
})

test('cancelling an in-flight browser sign-in leaves storage unchanged', async (t) => {
  const { accounts, writes } = fixture()
  let release
  const waiting = new Promise((resolve) => {
    release = resolve
  })
  const begin = t.mock.method(oauth, 'begin', async () => waiting)
  const calls = fetchFixture(t, () =>
    chatgptModels(['test-live', 'Test model']),
  )
  const pending = accounts.login({ kind: 'chatgpt' })
  await assert.rejects(accounts.login({ kind: 'router' }), /Вход уже начат/i)
  accounts.cancel()
  assert.equal(begin.mock.calls[0].arguments[0].signal.aborted, true)
  release(fakeSession)
  await assert.rejects(pending, /Вход отменён/i)
  assert.equal(writes.length, 0)
  assert.equal(calls.length, 0)
})
test('a sign-in without plan permission keeps only the registration for the next attempt', async (t) => {
  const { accounts, credential, saved } = fixture()
  const record = { ...fakeSession, planDisabled: true }
  const begin = t.mock.method(oauth, 'begin', async () => record)
  const calls = fetchFixture(t, () => chatgptModels(['test-live', 'Test']))
  const { profiles, error } = await accounts.login({ kind: 'chatgpt' })
  assert.match(error, /без доступа/)
  assert.equal(profiles[0].hasKey, false)
  assert.equal(profiles[0].planDisabled, true)
  assert.equal(calls.length, 0)
  assert.deepEqual(JSON.parse(credential(saved()[0].cipher)), {
    clientId: record.clientId,
    subject: record.subject,
  })
  await assert.rejects(accounts.active(profiles[0].id), /Войдите снова/)
  await accounts.login({ kind: 'chatgpt', id: profiles[0].id })
  assert.equal(begin.mock.calls[1].arguments[0].previous.planDisabled, true)
})
test('temporary errors retain refresh token, rejected refresh removes it', async (t) => {
  const { accounts, credential, saved } = fixture()
  t.mock.method(oauth, 'begin', async () => ({ ...fakeSession, expires: 0 }))
  let terminal = false
  t.mock.method(oauth, 'renew', async () => {
    throw Object.assign(Error('Denied'), { expired: terminal })
  })
  fetchFixture(t, () => chatgptModels(['test-live', 'Test']))
  const { id } = await accounts.login({ kind: 'chatgpt' })
  await assert.rejects(accounts.active(id), /Denied/)
  assert.equal(
    JSON.parse(credential(saved()[0].cipher)).refresh,
    fakeSession.refresh,
  )
  terminal = true
  await assert.rejects(accounts.active(id), /Denied/)
  assert.equal(accounts.visible()[0].signedOut, true)
  assert.equal(JSON.parse(credential(saved()[0].cipher)).refresh, undefined)
})


test('unreadable ChatGPT profiles can be removed locally with a revocation warning', async (t) => {
  const revoke = t.mock.method(oauth, 'revoke', async () => assert.fail('unknown credential'))
  const ciphers = [
    'broken',
    Buffer.from('mock-storage:{').toString('base64'),
    Buffer.from('mock-storage:{}').toString('base64'),
  ]
  for (const cipher of ciphers) {
    for (const signOut of [false, true]) {
      const { accounts } = fixture([
        { id: 'broken', auth: 'chatgpt', cipher, models: ['old'] },
      ])
      const result = await accounts.remove({ id: 'broken', signOut })
      assert.deepEqual(result.profiles, [])
      assert.match(result.warning, /Отзыв на сервере не подтверждён/)
    }
  }
  assert.equal(revoke.mock.callCount(), 0)
})

test('reauthorizing an unreadable ChatGPT profile creates a separate connection', async (t) => {
  const { accounts, saved } = fixture([{ id: 'broken', auth: 'chatgpt', cipher: 'broken', models: ['old'] }])
  const begin = t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  fetchFixture(t, () => chatgptModels(['new', 'New']))
  const result = await accounts.login({ id: 'broken', kind: 'chatgpt' })
  assert.notEqual(result.id, 'broken')
  assert.equal(saved().length, 2)
  assert.match(result.warning, /Отзыв на сервере не подтверждён/)
  assert.equal(begin.mock.calls[0].arguments[0].previous, undefined)
})

test('same ChatGPT identity retains the selected catalog on temporary discovery failure', async (t) => {
  const { accounts, saved, credential } = fixture()
  let record = { ...fakeSession }
  t.mock.method(oauth, 'begin', async () => record)
  let unavailable = false
  fetchFixture(t, () => unavailable ? new Response(null, { status: 503 }) : chatgptModels(['selected', 'Selected']))
  const { id } = await accounts.login({ kind: 'chatgpt' })
  unavailable = true
  record = { ...fakeSession, access: 'rotated' }
  const result = await accounts.login({ kind: 'chatgpt', id })
  assert.match(result.error, /503/)
  assert.equal(result.profiles[0].model, 'selected')
  assert.deepEqual(result.profiles[0].models, ['selected'])
  assert.deepEqual(result.profiles[0].labels, { selected: 'Selected' })
  assert.equal(JSON.parse(credential(saved()[0].cipher)).access, 'rotated')
})

test('reauthorization never transfers cached model rights to another or revoked identity', async (t) => {
  const { accounts } = fixture()
  let record = { ...fakeSession }
  t.mock.method(oauth, 'begin', async () => record)
  let status = 200
  fetchFixture(t, () => status === 200 ? chatgptModels(['selected', 'Selected']) : new Response(null, { status }))
  const { id } = await accounts.login({ kind: 'chatgpt' })
  for (const next of [
    { ...fakeSession, subject: 'different' },
    { ...fakeSession, clientId: 'different' },
  ]) {
    status = 503
    record = next
    const result = await accounts.login({ kind: 'chatgpt', id })
    assert.deepEqual(result.profiles[0].models, [])
    assert.equal(result.profiles[0].model, '')
  }
  status = 200
  record = { ...fakeSession }
  await accounts.login({ kind: 'chatgpt', id })
  status = 403
  const result = await accounts.login({ kind: 'chatgpt', id })
  assert.deepEqual(result.profiles[0].models, [])
  assert.equal(result.profiles[0].model, '')
})

test('OpenRouter reauthorization does not reuse an unverified identity catalog', async (t) => {
  const { accounts } = fixture()
  t.mock.method(oauth, 'begin', async () => ({ access: 'router-key' }))
  let unavailable = false
  fetchFixture(t, () => unavailable ? new Response(null, { status: 503 }) : Response.json({ data: [{ id: 'openai/gpt-test' }] }))
  const { id } = await accounts.login({ kind: 'router' })
  unavailable = true
  const result = await accounts.login({ kind: 'router', id })
  assert.deepEqual(result.profiles[0].models, [])
  assert.equal(result.profiles[0].model, '')
})


test('ChatGPT catalog refresh clears cached permissions after a forbidden or empty catalog', async (t) => {
  const { accounts } = fixture()
  t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  let status = 200
  fetchFixture(t, () => status === 200 ? chatgptModels(['selected', 'Selected']) :
    status === 204 ? chatgptModels() : new Response(null, { status }))
  const { id } = await accounts.login({ kind: 'chatgpt' })
  for (const denied of [403, 204]) {
    status = 200
    await accounts.reload(id)
    status = denied
    await assert.rejects(accounts.reload(id))
    assert.deepEqual(accounts.visible()[0].models, [])
    assert.equal(accounts.visible()[0].model, '')
  }
})

for (const phase of ['headers', 'body']) {
  test('same ChatGPT identity keeps its catalog when discovery times out during ' + phase, async (t) => {
    const { accounts } = fixture()
    t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
    let timedOut = false
    const controller = new AbortController()
    fetchFixture(t, () => {
      if (!timedOut) return chatgptModels(['selected', 'Selected'])
      const fail = () => {
        controller.abort(new DOMException('catalog timed out', 'TimeoutError'))
        throw controller.signal.reason
      }
      if (phase === 'headers') return fail()
      const response = chatgptModels(['unused', 'Unused'])
      t.mock.method(response, 'json', async () => fail())
      return response
    })
    const { id } = await accounts.login({ kind: 'chatgpt' })
    t.mock.method(AbortSignal, 'timeout', () => controller.signal)
    timedOut = true
    const result = await accounts.login({ kind: 'chatgpt', id })
    assert.ok(result.error)
    assert.equal(result.profiles[0].model, 'selected')
    assert.deepEqual(result.profiles[0].models, ['selected'])
    assert.deepEqual(result.profiles[0].labels, { selected: 'Selected' })
  })
}
test('catalog refresh retains cached models after token renewal followed by a temporary failure', async (t) => {
  const { accounts } = fixture()
  t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  t.mock.method(oauth, 'renew', async () => ({ ...fakeSession, access: 'renewed' }))
  let statuses = [200]
  fetchFixture(t, () => {
    const status = statuses.shift()
    return status === 200 ? chatgptModels(['selected', 'Selected']) : new Response(null, { status })
  })
  const { id } = await accounts.login({ kind: 'chatgpt' })
  statuses = [401, 503]
  await assert.rejects(accounts.reload(id), /503/)
  assert.deepEqual(accounts.visible()[0].models, ['selected'])
  assert.equal(accounts.visible()[0].model, 'selected')
  statuses = [401, 401]
  await assert.rejects(accounts.reload(id), /401/)
  assert.deepEqual(accounts.visible()[0].models, [])
})

test('same ChatGPT identity keeps its catalog if the successful response body disconnects', async (t) => {
  const { accounts } = fixture()
  t.mock.method(oauth, 'begin', async () => ({ ...fakeSession }))
  let disconnected = false
  fetchFixture(t, () => disconnected
    ? new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')) } }))
    : chatgptModels(['selected', 'Selected']))
  const { id } = await accounts.login({ kind: 'chatgpt' })
  disconnected = true
  const result = await accounts.login({ kind: 'chatgpt', id })
  assert.ok(result.error)
  assert.deepEqual(result.profiles[0].models, ['selected'])
  assert.equal(result.profiles[0].model, 'selected')
})

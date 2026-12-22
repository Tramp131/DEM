'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { randomUUID } = require('node:crypto')
const { createBridge } = require('../web-bridge')

const origin = 'chrome-extension://' + 'a'.repeat(32)
const site = 'https://example.test/start'

function post(code, route, body, options = {}) {
  const [port, secret] = code.split('.')
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  const headers = {
    Origin: origin,
    Authorization: 'Bearer ' + secret,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...options.headers,
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/' + route,
      method: 'POST', headers, agent: false, timeout: options.timeout || 2000,
      signal: options.signal,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, value: JSON.parse(text) })
        } catch (error) { reject(error) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('HTTP test timeout')))
    req.on('error', reject)
    req.end(payload)
  })
}

async function pair(t, onChange) {
  const bridge = createBridge({ onChange })
  t.after(() => bridge.stop())
  const code = await bridge.start()
  const client = randomUUID()
  assert.deepEqual((await post(code, 'connect', { client, url: site, title: 'Start' })).value, { ok: true })
  return { bridge, code, client }
}

function samplePage() {
  return {
    url: 'https://example.test/next', title: 'Next', text: 'Example contents', pageId: randomUUID(),
    elements: [
      { id: '1', label: 'More', kind: 'link', href: 'https://example.test/more' },
      { id: '2', label: 'Expand', kind: 'button' },
    ],
  }
}

test('pairing exposes only status, authenticates the extension and consumes the code once', async (t) => {
  const changes = []
  const bridge = createBridge({ onChange: status => changes.push(status) })
  t.after(() => bridge.stop())
  assert.deepEqual(bridge.status(), { state: 'off' })
  const code = await bridge.start()
  assert.match(code, /^\d{1,5}\.[A-Za-z0-9_-]{43}$/)
  assert.equal(Buffer.from(code.split('.')[1], 'base64url').length, 32)
  assert.deepEqual(bridge.status(), { state: 'waiting' })
  const client = randomUUID()
  const body = { client, url: site, title: 'Start' }
  for (const headers of [
    { Origin: 'https://bad.test' }, { Origin: 'null' },
    { Origin: 'chrome-extension://' + 'q'.repeat(32) },
    { Host: 'bad.test' }, { Authorization: 'Bearer wrong' },
    { 'Content-Type': 'text/plain' },
  ]) {
    const denied = await post(code, 'connect', body, { headers })
    assert.ok(denied.status >= 400 && denied.status < 500)
    assert.notEqual(denied.headers['access-control-allow-origin'], '*')
    assert.notEqual(denied.headers['access-control-allow-origin'], 'https://bad.test')
  }
  assert.equal(bridge.status().state, 'waiting')
  assert.deepEqual((await post(code, 'connect', body)).value, { ok: true })
  assert.deepEqual(bridge.status(), { state: 'connected', url: site, title: 'Start' })
  assert.equal((await post(code, 'connect', { ...body, client: randomUUID() })).status, 409)
  for (const [otherClient, headers] of [
    [randomUUID(), {}], [client, { Origin: 'chrome-extension://' + 'b'.repeat(32) }],
  ]) {
    const denied = await post(code, 'disconnect', { client: otherClient }, { headers })
    assert.ok(denied.status >= 400 && denied.status < 500)
  }
  assert.equal(bridge.status().state, 'connected')
  assert.deepEqual((await post(code, 'disconnect', { client })).value, { ok: true })
  assert.deepEqual(bridge.status(), { state: 'off' })
  assert.deepEqual(changes.map(s => s.state), ['waiting', 'connected', 'off'])
})

test('bridge permits one action at a time, accepts only the matching result and snapshots the current page', async (t) => {
  const { bridge, code, client } = await pair(t)
  const snapshot = samplePage()
  await assert.rejects(bridge.request({ action: 'click', pageId: snapshot.pageId, targetId: '1' }))
  const pending = bridge.request({ action: 'inspect' })
  await assert.rejects(bridge.request({ action: 'inspect' }))
  const command = (await post(code, 'next', { client })).value
  assert.match(command.id, /^[\w-]+$/)
  assert.deepEqual(command, { id: command.id, action: 'inspect' })
  assert.equal((await post(code, 'next', { client })).status, 409)
  assert.equal((await post(code, 'result', { client, id: randomUUID(), value: snapshot })).status, 409)
  assert.deepEqual((await post(code, 'result', { client, id: command.id, value: snapshot })).value, { ok: true })
  assert.deepEqual(await pending, snapshot)
  assert.equal((await post(code, 'result', { client, id: command.id, value: snapshot })).status, 409)
  assert.deepEqual(bridge.status(), { state: 'connected', url: snapshot.url, title: snapshot.title })
  await assert.rejects(bridge.request({ action: 'click', pageId: randomUUID(), targetId: '1' }))
  await assert.rejects(bridge.request({ action: 'click', pageId: snapshot.pageId, targetId: '9' }))
  const click = bridge.request({ action: 'click', pageId: snapshot.pageId, targetId: '1' })
  const next = (await post(code, 'next', { client })).value
  assert.notEqual(next.id, command.id)
  assert.deepEqual(next, { id: next.id, action: 'click', pageId: snapshot.pageId, targetId: '1' })
  assert.deepEqual((await post(code, 'result', { client, id: next.id, value: { clicked: true } })).value, { ok: true })
  assert.deepEqual(await click, { clicked: true })
  await assert.rejects(bridge.request({ action: 'click', pageId: snapshot.pageId, targetId: '1' }))
  await assert.rejects(bridge.request({ action: 'execute', code: 'alert(1)' }))
})

test('invalid JSON, page URLs and oversized payloads cannot establish a session', async (t) => {
  const bridge = createBridge()
  t.after(() => bridge.stop())
  const code = await bridge.start()
  const client = randomUUID()
  for (const body of [
    '{', [], { client: 'fake-client', url: site, title: 'Start' },
    { client, url: 'file:///local/private.txt', title: '' },
    { client, url: site, title: 'x'.repeat(201) },
    { client, url: site, title: 'x'.repeat(1100000) },
  ]) {
    // Сервер отвечает 413 и закрывает соединение, не дочитав мегабайтное тело.
    // На macOS и Windows клиент при этом может получить ECONNRESET или EPIPE
    // раньше, чем разберёт ответ. Для теста это тоже отказ.
    const response = await post(code, 'connect', body).catch((error) => {
      if (['ECONNRESET', 'EPIPE'].includes(error.code)) return { status: 413 }
      throw error
    })
    assert.ok(response.status >= 400 && response.status < 500)
  }
  assert.deepEqual(bridge.status(), { state: 'waiting' })
})

test('extension errors reject the action without forwarding sensitive error text', async (t) => {
  const { bridge, code, client } = await pair(t)
  const pending = bridge.request({ action: 'inspect' })
  const rejected = assert.rejects(pending, error => {
    assert.doesNotMatch(error.message, /SENSITIVE_TEST_TEXT/)
    return true
  })
  const command = (await post(code, 'next', { client })).value
  assert.deepEqual((await post(code, 'result', { client, id: command.id, error: 'SENSITIVE_TEST_TEXT' })).value, { ok: true })
  await rejected
})

test('an invalid inspect result cannot be delivered to DEM', async (t) => {
  const { bridge, code, client } = await pair(t)
  const pending = bridge.request({ action: 'inspect' })
  const rejected = assert.rejects(pending)
  const command = (await post(code, 'next', { client })).value
  const value = { ...samplePage(), text: 'x'.repeat(12001) }
  assert.equal((await post(code, 'result', { client, id: command.id, value })).status, 400)
  await rejected
  assert.deepEqual(bridge.status(), { state: 'off' })
})

test('aborting a request after it was delivered revokes the connection', async (t) => {
  const { bridge, code, client } = await pair(t)
  const controller = new AbortController()
  const pending = bridge.request({ action: 'inspect' }, controller.signal)
  const rejected = assert.rejects(pending)
  await post(code, 'next', { client })
  controller.abort()
  await rejected
  assert.deepEqual(bridge.status(), { state: 'off' })
  await assert.rejects(post(code, 'next', { client }))
})

test('a replacement pairing invalidates the first connection and rejects its pending action', async (t) => {
  const { bridge, code, client } = await pair(t)
  const pending = bridge.request({ action: 'inspect' })
  const rejected = assert.rejects(pending)
  const replacement = await bridge.start()
  await rejected
  assert.notEqual(replacement, code)
  assert.deepEqual(bridge.status(), { state: 'waiting' })
  await assert.rejects(bridge.request({ action: 'inspect' }))
  await assert.rejects(post(code, 'connect', { client, url: site, title: 'Start' }))
})

test('pairing expiry and loss of extension traffic close the listener', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bridge = createBridge()
  t.after(() => bridge.stop())
  const expiredCode = await bridge.start()
  t.mock.timers.tick(180000)
  assert.deepEqual(bridge.status(), { state: 'off' })
  await assert.rejects(post(expiredCode, 'connect', { client: randomUUID(), url: site, title: 'Start' }))
  const code = await bridge.start()
  const client = randomUUID()
  assert.deepEqual((await post(code, 'connect', { client, url: site, title: 'Start' })).value, { ok: true })
  t.mock.timers.tick(30000)
  assert.deepEqual(bridge.status(), { state: 'off' })
  await assert.rejects(post(code, 'next', { client }))
})

test('stopping while a listener is starting cannot leave an abandoned listener', async (t) => {
  const bridge = createBridge()
  t.after(() => bridge.stop())
  const pending = bridge.start()
  const rejected = assert.rejects(pending)
  bridge.stop()
  await rejected
  assert.deepEqual(bridge.status(), { state: 'off' })
  assert.match(await bridge.start(), /^\d{1,5}\./)
})

// A competing long poll returns 409 once the other is registered, so the
// tests can advance the clock or deliver an action without real-time sleeps.
async function heldPoll(code, client) {
  const polls = [post(code, 'next', { client }), post(code, 'next', { client })]
  assert.equal((await Promise.race(polls)).status, 409)
  return async () => {
    const responses = await Promise.all(polls)
    return responses.find(response => response.status === 200)
  }
}

test('a waiting long poll receives an action and renews the connection on delivery', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bridge, code, client } = await pair(t)
  const received = await heldPoll(code, client)
  t.mock.timers.tick(14000)
  const pending = bridge.request({ action: 'inspect' })
  pending.catch(() => {})
  const { value: command } = await received()
  assert.equal(command.action, 'inspect')
  t.mock.timers.tick(20000)
  assert.equal(bridge.status().state, 'connected')
  const value = samplePage()
  assert.deepEqual((await post(code, 'result', { client, id: command.id, value })).value, { ok: true })
  assert.deepEqual(await pending, value)
})

test('idle long polls expire after 15 seconds and do not prolong session activity', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { bridge, code, client } = await pair(t)
  for (let i = 0; i < 59; i++) {
    const received = await heldPoll(code, client)
    t.mock.timers.tick(15000)
    assert.deepEqual((await received()).value, {})
    assert.equal(bridge.status().state, 'connected')
  }
  t.mock.timers.tick(15000)
  assert.deepEqual(bridge.status(), { state: 'off' })
})

test('a connection disappearing during a long poll revokes the paired session', { timeout: 3000 }, async (t) => {
  let disconnected
  const off = new Promise(resolve => { disconnected = resolve })
  const { bridge, code, client } = await pair(t, status => {
    if (status.state === 'off') disconnected()
  })
  const controllers = [new AbortController(), new AbortController()]
  const polls = controllers.map(controller => post(code, 'next', { client }, { signal: controller.signal }))
  assert.equal((await Promise.race(polls)).status, 409)
  controllers.forEach(controller => controller.abort())
  await Promise.allSettled(polls)
  await off
  assert.deepEqual(bridge.status(), { state: 'off' })
})

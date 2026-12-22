'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { randomUUID } = require('node:crypto')
const { runWeb } = require('../web-agent')

// Run the actual session and planning code. Replace only the OS integration,
// the local HTTP bridge (whose protocol has its own integration tests), and the model.
const filename = path.resolve(__dirname, '../web-session.js')
const loadSession = vm.runInThisContext(`(function (require, module, exports) { ${fs.readFileSync(filename, 'utf8')}\n})`, { filename })
const source = { id: 'fixture', type: 'openai', url: 'https://model.invalid/v1', name: 'Test model', models: ['test'] }
const site = 'https://example.test/menu'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(predicate(), 'expected asynchronous action did not occur')
}

function fixture(t, options = {}) {
  let bridgeState = { state: 'off' }, notify, sequence = 0, clipboardText = '', clears = 0, reads = 0
  const calls = { asks: [], opened: [], model: [], requests: [], events: [], writes: [], signals: [] }
  function transition(next) {
    bridgeState = next
    notify(next)
  }
  const bridge = {
    status: () => ({ ...bridgeState }),
    async start() {
      bridge.stop()
      sequence++
      const code = `${54320 + sequence}.${String(sequence).repeat(43)}`
      transition({ state: 'waiting' })
      return code
    },
    stop() {
      if (bridgeState.state !== 'off') transition({ state: 'off' })
    },
    pair(url) {
      assert.equal(bridgeState.state, 'waiting')
      transition({ state: 'connected', url, title: 'Menu' })
    },
    async request(command, signal) {
      assert.equal(bridgeState.state, 'connected')
      signal.throwIfAborted()
      calls.requests.push(command)
      return {
        url: bridgeState.url, title: 'Menu', text: 'Example page text', pageId: randomUUID(),
        elements: [{ id: '1', label: 'Menu', kind: 'link', href: new URL('details', bridgeState.url).href }],
      }
    },
  }
  const exports = { exports: {} }
  const stubs = {
    './web-bridge': { createBridge({ onChange }) { notify = onChange; return bridge } },
    './web-install': { exportExtension: async () => '/synthetic/extension' },
    './web-agent': { runWeb(deps, input, signal) {
      calls.signals.push(signal)
      return runWeb({ ...deps, modelChat: async (account, messages) => {
        calls.model.push({ account, messages })
        return { content: options.reply || '{"answer":"Example page"}' }
      } }, input, signal)
    } },
  }
  loadSession(name => {
    assert.ok(Object.hasOwn(stubs, name), `unexpected dependency: ${name}`)
    return stubs[name]
  }, exports, exports.exports)
  const session = exports.exports.createWebSession({
    dir: '/synthetic',
    accounts: { visible: () => [source], active: async () => source },
    ask: async (details, signal) => {
      calls.asks.push({ details, signal })
      return options.ask ? options.ask(details, signal) : true
    },
    shell: { openExternal: async url => { calls.opened.push(url); return options.open?.(url, bridge) } },
    clipboard: {
      readText() { reads++; return clipboardText },
      clear() { clears++; clipboardText = '' },
      writeText(value) { calls.writes.push(value); clipboardText = value },
    },
    emit: data => calls.events.push(data),
  })
  t.after(() => session.stop())
  const state = () => session.control({ action: 'status' })
  const copy = () => session.control({ action: 'copy' })
  const pair = async (url = site) => { await copy(); bridge.pair(url) }
  const run = (text, signal = new AbortController().signal) => session.run({ text, profile: source.id, model: 'test' }, signal)
  return { session, calls, state, copy, pair, run, bridge, text: () => clipboardText,
    replaceClipboard(value) { clipboardText = value }, clears: () => clears, reads: () => reads }
}

test('pairing code is available only through the clipboard and is cleared when connected', async t => {
  const f = fixture(t)
  assert.deepEqual(await f.state(), { state: 'off' })
  assert.deepEqual(await f.copy(), { state: 'waiting' })
  const code = f.text()
  assert.match(code, /^\d{5}\.[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(await f.copy(), { state: 'waiting' })
  assert.equal(f.text(), code)
  assert.equal(f.clears(), 0)
  f.bridge.pair(site)
  assert.equal(f.text(), '')
  assert.equal(f.clears(), 1)
  assert.deepEqual(await f.state(), { state: 'connected', site: 'https://example.test' })
  assert.ok(!JSON.stringify(f.calls.events).includes(code))
})

test('pairing and disconnect preserve clipboard text that the owner copied afterward', async t => {
  const f = fixture(t)
  await f.copy()
  f.replaceClipboard('owner clipboard')
  f.bridge.pair(site)
  assert.equal(f.text(), 'owner clipboard')
  assert.equal(f.clears(), 0)
  await f.copy()
  f.replaceClipboard('other clipboard text')
  assert.deepEqual(await f.session.control({ action: 'stop' }), { state: 'off' })
  assert.equal(f.text(), 'other clipboard text')
  assert.equal(f.clears(), 0)
})

test('stop removes its own code and a new pairing uses a different one', async t => {
  const f = fixture(t)
  await f.copy()
  const first = f.text()
  await f.session.control({ action: 'stop' })
  assert.equal(f.text(), '')
  assert.equal(f.clears(), 1)
  await f.copy()
  assert.notEqual(f.text(), first)
  const next = f.text()
  f.bridge.stop() // expiration or extension-side termination while waiting
  assert.equal(f.text(), '')
  assert.equal(f.clears(), 2)
  assert.ok(!JSON.stringify(f.calls.events).includes(next))
})

test('parent cancellation during open consent aborts the dialog and prevents late approval from opening a site', async t => {
  const decision = deferred()
  const f = fixture(t, { ask: () => decision.promise })
  await f.pair()
  const controller = new AbortController()
  const running = f.run('/web открой https://example.test/', controller.signal)
  const rejected = assert.rejects(running, /остановлено/i)
  await until(() => f.calls.asks.length === 1)
  assert.equal(f.calls.asks[0].details.web, 'open')
  controller.abort()
  assert.equal(f.calls.asks[0].signal.aborted, true)
  assert.deepEqual(await f.state(), { state: 'off' })
  decision.resolve(true)
  await rejected
  assert.deepEqual(f.calls.opened, [])
  assert.deepEqual(f.calls.model, [])
})

test('stop during share consent aborts the task before any page contents reach a model', async t => {
  const decision = deferred()
  const f = fixture(t, { ask: () => decision.promise })
  await f.pair()
  const running = f.run('/web прочитай вкладку')
  const rejected = assert.rejects(running, /остановлено/i)
  await until(() => f.calls.asks.length === 1)
  assert.equal(f.calls.asks[0].details.web, 'share')
  await assert.rejects(f.copy(), /завершите задание/i)
  assert.deepEqual(await f.session.control({ action: 'stop' }), { state: 'off' })
  assert.equal(f.calls.asks[0].signal.aborted, true)
  decision.resolve(true)
  await rejected
  assert.deepEqual(f.calls.model, [])
  assert.deepEqual(f.calls.requests.map(command => command.action), ['inspect'])
})

test('extension disconnect during click consent aborts the task and prevents the approved click', async t => {
  const decision = deferred()
  const f = fixture(t, {
    reply: '{"click":"1"}',
    ask: details => details.web === 'click' ? decision.promise : true,
  })
  await f.pair()
  const running = f.run('/web нажми «Меню»')
  const rejected = assert.rejects(running, /вкладка отключена/i)
  await until(() => f.calls.asks.some(call => call.details.web === 'click'))
  assert.equal(f.calls.model.length, 1)
  f.bridge.stop()
  assert.equal(f.calls.asks.at(-1).signal.aborted, true)
  decision.resolve(true)
  await rejected
  assert.deepEqual(f.calls.requests.map(command => command.action), ['inspect'])
  assert.deepEqual(await f.state(), { state: 'off' })
})

test('a task awaiting pairing can copy a code, and cancellation clears it and wakes up the task', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  const running = f.run('/web прочитай вкладку', controller.signal)
  const rejected = assert.rejects(running, /остановлено/i)
  await until(() => f.calls.events.some(event => event.pairWeb))
  assert.deepEqual(await f.copy(), { state: 'waiting' })
  assert.notEqual(f.text(), '')
  controller.abort()
  await rejected
  assert.deepEqual(await f.state(), { state: 'off' })
  assert.equal(f.text(), '')
  assert.deepEqual(f.calls.requests, [])
})

test('opening a new requested site replaces the old pairing without aborting the current run', async t => {
  const f = fixture(t)
  await f.pair()
  const previous = f.calls.writes.at(-1)
  const target = 'https://other.test/menu'
  const running = f.run(`/web открой ${target} и прочитай страницу`)
  await until(() => f.calls.events.some(event => event.pairWeb))
  assert.deepEqual(f.calls.opened, [target])
  assert.equal(f.calls.signals.at(-1).aborted, false)
  await f.copy()
  assert.notEqual(f.text(), previous)
  f.bridge.pair(target)
  assert.deepEqual(await running, { text: 'Example page' })
  assert.equal(f.text(), '')
  assert.deepEqual(await f.state(), { state: 'connected', site: 'https://other.test' })
  assert.equal(f.calls.model.length, 1)
})


test('an old tab disconnecting while openExternal is still resolving cannot cancel the new pairing', async t => {
  const f = fixture(t, { open: (_url, bridge) => bridge.stop() })
  await f.pair()
  const target = 'https://other.test/menu'
  const running = f.run(`/web открой ${target} и прочитай страницу`)
  let error
  void running.catch(failure => { error = failure })
  await until(() => error || f.calls.events.some(event => event.pairWeb))
  assert.equal(error, undefined, 'opening a new site must not be aborted by the previous tab disconnecting')
  assert.equal(f.calls.signals.at(-1).aborted, false)
  await f.copy()
  f.bridge.pair(target)
  assert.deepEqual(await running, { text: 'Example page' })
  assert.equal(f.calls.model.length, 1)
})

test('stopping a task before its code was copied never reads the owner clipboard', async t => {
  const f = fixture(t)
  f.replaceClipboard('private clipboard text')
  const running = f.run('/web прочитай вкладку')
  const rejected = assert.rejects(running, /остановлено/i)
  await until(() => f.calls.events.some(event => event.pairWeb))
  assert.deepEqual(f.calls.writes, [])
  await f.session.control({ action: 'stop' })
  await rejected
  assert.equal(f.text(), 'private clipboard text')
  assert.equal(f.reads(), 0)
  assert.equal(f.clears(), 0)
})

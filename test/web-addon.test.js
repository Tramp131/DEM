'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const secret = 'a'.repeat(43)
const code = '54321.' + secret
const extensionId = 'a'.repeat(32)
const pageId = '20333333-3333-4333-8333-333333333333'
const secondPageId = '20444444-4444-4444-8444-444444444444'
const popupSender = { id: extensionId, url: `chrome-extension://${extensionId}/web-popup.html` }

function event() {
  const listeners = []
  return {
    addListener(fn) { listeners.push(fn) },
    emit(...args) { return listeners.map(fn => fn(...args)) },
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(predicate(), 'expected asynchronous action did not occur')
}

function fixture(t, options = {}) {
  const pendingConnect = options.deferConnect && deferred()
  const requests = [], injections = [], polls = []
  const tab = { id: 7, windowId: 3, active: true, url: 'https://example.test/one', title: 'Example', status: 'complete' }
  let selected = tab, currentPageId = pageId, documentId = 'document-one'
  const chrome = {
    runtime: { id: extensionId, getURL: name => `chrome-extension://${extensionId}/${name}`, onMessage: event() },
    tabs: { query: async () => selected.id === undefined ? [] : [{ ...selected }], onActivated: event(), onRemoved: event(), onUpdated: event(), onReplaced: event() },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event() },
    scripting: {
      async executeScript(injection) {
        injections.push(injection)
        assert.equal(injection.target.tabId, tab.id)
        const command = injection.args[0]
        if (command.action === 'inspect') {
          return [{ frameId: 0, documentId, result: { pageId: currentPageId, url: tab.url, title: tab.title, text: 'Example', elements: [{ id: '1', label: 'Next', kind: 'link' }] } }]
        }
        if (injection.target.documentIds && !injection.target.documentIds.includes(documentId)) return []
        if (command.pageId !== currentPageId) return []
        return [{ frameId: 0, documentId, result: { clicked: true } }]
      },
    },
  }
  function response(json) { return { ok: true, json: async () => json } }
  const timers = new Map()
  const context = vm.createContext({
    chrome, URL, crypto, AbortController,
    setTimeout(fn, delay) { const id = setTimeout(fn, delay); timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id); clearTimeout(id) },
    importScripts(name) {
      assert.equal(name, 'web-dom.js')
      vm.runInContext('function demPage(command) { return command }', context)
    },
    fetch(url, options) {
      const route = new URL(url).pathname
      requests.push({ url, route, options, body: JSON.parse(options.body) })
      if (pendingConnect && route === '/connect') return pendingConnect.promise.then(response)
      if (route === '/next') {
        const pending = deferred()
        polls.push({ ...pending, signal: options.signal })
        const abort = () => pending.reject(new Error('aborted'))
        options.signal.addEventListener('abort', abort, { once: true })
        if (options.signal.aborted) abort()
        return pending.promise.then(response)
      }
      return Promise.resolve(response({ ok: true }))
    },
  })
  const read = name => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8')
  vm.runInContext(read('web-addon.js'), context)
  const send = (type, data = {}, sender = popupSender) => new Promise(resolve => {
    const returns = chrome.runtime.onMessage.emit({ type, ...data }, sender, reply => resolve(JSON.parse(JSON.stringify(reply))))
    if (!returns.includes(true)) resolve(undefined)
  })
  const all = route => requests.filter(item => item.route === route)
  t.after(async () => {
    await send('dem-web-disconnect')
    for (const id of timers.keys()) clearTimeout(id)
  })
  const connect = async () => {
    const status = await send('dem-web-connect', { code, tabId: tab.id, windowId: tab.windowId, site: new URL(tab.url).origin })
    assert.equal(status.state, 'connected')
    await until(() => polls.length > 0)
    return status
  }
  const deliver = async command => {
    const pollCount = polls.length
    assert.ok(pollCount)
    polls.at(-1).resolve(command)
    await until(() => polls.length > pollCount)
  }
  return {
    send, connect, deliver, requests, injections, polls, tab, chrome, all, pendingConnect,
    expirePoll() {
      const entries = [...timers.values()].filter(timer => timer.delay > 15000 && timer.delay < 30000)
      assert.equal(entries.length, 1, 'long poll has a finite timeout above the bridge hold time')
      entries[0].fn()
    },
    selectOtherTab() { selected = { ...tab, id: 8, url: 'https://unrelated.test/' }; chrome.tabs.onActivated.emit({ tabId: 8, windowId: 3 }) },
    closeTab() { selected = {}; chrome.tabs.onRemoved.emit(tab.id, { windowId: 3, isWindowClosing: false }) },
    navigate(url) {
      tab.url = url
      currentPageId = secondPageId
      documentId = 'document-two'
      chrome.tabs.onUpdated.emit(tab.id, { status: 'loading', url }, { ...tab })
    },
  }
}

const inspect = id => ({ id, action: 'inspect' })
const click = (id, snapshot = pageId, targetId = '1') => ({ id, action: 'click', pageId: snapshot, targetId })

test('validates the pairing code before making a local request', async t => {
  const f = fixture(t)
  for (const invalid of ['not-a-code', '01234.' + secret, '65536.' + secret, '1234.' + secret, '54321.' + secret + '/', '54321.' + secret.slice(1)]) {
    const status = await f.send('dem-web-connect', { code: invalid, tabId: f.tab.id, windowId: f.tab.windowId, site: 'https://example.test' })
    assert.equal(status.state, 'off')
    assert.ok(status.error)
  }
  assert.equal(f.requests.length, 0)
})

test('pairs the selected tab using only the local authenticated POST protocol', async t => {
  const f = fixture(t)
  const status = await f.connect()
  assert.equal(status.site, 'https://example.test')
  assert.equal(JSON.stringify(status).includes(secret), false)
  const connection = f.all('/connect')[0]
  assert.equal(connection.url, 'http://127.0.0.1:54321/connect')
  assert.equal(connection.options.method, 'POST')
  assert.equal(connection.options.redirect, 'error')
  assert.equal(connection.options.credentials, 'omit')
  assert.equal(connection.options.headers['Content-Type'], 'application/json')
  assert.equal(connection.options.headers.Authorization, 'Bearer ' + secret)
  assert.match(connection.body.client, /^[0-9a-f-]{36}$/)
  assert.deepEqual(connection.body, { client: connection.body.client, title: 'Example', url: f.tab.url })
  assert.deepEqual(f.all('/next')[0].body, { client: connection.body.client })
})

function emptyLastFocusedQuery(f, windows, tabs) {
  f.chrome.windows.getAll = async () => windows
  f.chrome.tabs.query = async query => {
    if (query.lastFocusedWindow) return []
    assert.ok(Number.isInteger(query.windowId), 'fallback must name the selected browser window')
    assert.equal(query.active, true)
    return tabs.filter(tab => tab.active && tab.windowId === query.windowId)
  }
}

test('finds the active tab in the only focused browser window when lastFocusedWindow is empty', async t => {
  const f = fixture(t)
  emptyLastFocusedQuery(f, [{ id: 3, type: 'normal', focused: true }], [f.tab])
  const status = await f.send('dem-web-status')
  assert.equal(status.site, 'https://example.test')
  assert.equal(status.tabId, f.tab.id)
  await f.connect()
  await f.deliver(inspect('read'))
  await f.deliver(click('press'))
  assert.deepEqual(f.all('/result').at(-1).body.value, { clicked: true })
})

test('when DEM takes focus, an empty lastFocusedWindow can keep only the paired active tab', async t => {
  const f = fixture(t)
  await f.connect()
  emptyLastFocusedQuery(f, [
    { id: 3, type: 'normal', focused: false }, { id: 5, type: 'normal', focused: false },
  ], [f.tab, { ...f.tab, id: 8, windowId: 5, url: 'https://unrelated.test/' }])
  await f.deliver(inspect('read'))
  await f.deliver(click('press'))
  assert.deepEqual(f.all('/result').at(-1).body.value, { clicked: true })
  assert.equal(f.all('/disconnect').length, 0)
})

test('fallback cannot issue a command if a different browser window is focused', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('read'))
  emptyLastFocusedQuery(f, [
    { id: 3, type: 'normal', focused: false }, { id: 5, type: 'normal', focused: true },
  ], [f.tab, { ...f.tab, id: 8, windowId: 5, url: 'https://unrelated.test/' }])
  f.polls.at(-1).resolve(click('press'))
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.injections.length, 1)
})

test('fallback cannot issue a command if the paired tab is no longer active in its window', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('read'))
  emptyLastFocusedQuery(f, [{ id: 3, type: 'normal', focused: false }], [
    { ...f.tab, active: false }, { ...f.tab, id: 8, url: 'https://unrelated.test/' },
  ])
  f.polls.at(-1).resolve(click('press'))
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.injections.length, 1)
})

test('without a pairing, fallback refuses ambiguous or unfocused windows', async t => {
  const f = fixture(t)
  const otherWindow = { id: 5, type: 'normal', focused: true }
  for (const windows of [
    [{ id: 3, type: 'normal', focused: false }],
    [{ id: 3, type: 'normal', focused: true }, otherWindow],
    [{ id: 3, type: 'popup', focused: true }],
    [{ id: 3, type: 'normal', focused: true }, { ...otherWindow, type: 'devtools' }],
  ]) {
    emptyLastFocusedQuery(f, windows, [f.tab])
    assert.equal((await f.send('dem-web-status')).site, '')
  }
})

test('rejects pairing if the site or tab shown in the popup has changed', async t => {
  const f = fixture(t)
  const settings = { code, tabId: f.tab.id, windowId: f.tab.windowId, site: 'https://example.test' }
  for (const change of [{ tabId: 8 }, { windowId: 2 }, { site: 'https://different.test' }]) {
    assert.equal((await f.send('dem-web-connect', { ...settings, ...change })).state, 'off')
  }
  assert.equal(f.requests.length, 0)
})

test('ignores runtime messages from other extension pages or web content', async t => {
  const f = fixture(t)
  assert.equal(await f.send('dem-web-connect', { code }, { ...popupSender, url: 'https://example.test/' }), undefined)
  assert.equal(await f.send('dem-web-connect', { code }, { ...popupSender, url: `chrome-extension://${extensionId}/other.html` }), undefined)
  assert.equal(f.requests.length, 0)
})

test('only clicks an id from a current inspect and consumes that snapshot', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(click('before'))
  assert.ok(f.all('/result').at(-1).body.error)
  assert.equal(f.injections.length, 0)
  await f.deliver(inspect('read'))
  const snapshot = f.all('/result').at(-1).body.value
  assert.equal(snapshot.pageId, pageId)
  assert.equal(f.injections[0].target.tabId, f.tab.id)
  assert.deepEqual(JSON.parse(JSON.stringify(f.injections[0].args[0])), { action: 'inspect' })
  await f.deliver(click('press'))
  assert.deepEqual(f.all('/result').at(-1).body.value, { clicked: true })
  await f.deliver(click('again'))
  assert.ok(f.all('/result').at(-1).body.error)
  assert.equal(f.injections.filter(({ args }) => args[0].action === 'click').length, 1)
})

test('rejects a target omitted from inspect, even with its page id', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('read'))
  await f.deliver(click('unknown', pageId, '99'))
  assert.ok(f.all('/result').at(-1).body.error)
  assert.equal(f.injections.length, 1)
})

test('switching tabs aborts pending polls; a late command cannot click another tab', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('read'))
  const pending = f.polls.at(-1)
  f.selectOtherTab()
  pending.resolve(click('late'))
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(pending.signal.aborted, true)
  assert.equal(f.injections.length, 1)
  assert.equal((await f.send('dem-web-status')).state, 'off')
})

test('closing a paired tab immediately ends the session', async t => {
  const f = fixture(t)
  await f.connect()
  f.closeTab()
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.polls[0].signal.aborted, true)
  assert.equal((await f.send('dem-web-status')).state, 'off')
})

test('another browser window taking focus revokes access', async t => {
  const f = fixture(t)
  await f.connect()
  f.chrome.windows.onFocusChanged.emit(-1)
  assert.equal((await f.send('dem-web-status')).state, 'connected')
  f.chrome.windows.onFocusChanged.emit(5)
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.polls[0].signal.aborted, true)
})

test('replacing the paired tab revokes access instead of adopting the new id', async t => {
  const f = fixture(t)
  await f.connect()
  f.chrome.tabs.onReplaced.emit(8, f.tab.id)
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.polls[0].signal.aborted, true)
})

test('a same-origin navigation keeps the session but needs a fresh inspect', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('read'))
  f.navigate('https://example.test/two')
  await f.deliver(click('stale'))
  assert.ok(f.all('/result').at(-1).body.error)
  assert.equal(f.injections.length, 1)
  await f.deliver(inspect('next-page'))
  assert.equal(f.all('/result').at(-1).body.value.pageId, secondPageId)
  await f.deliver(click('next-click', secondPageId))
  assert.deepEqual(f.all('/result').at(-1).body.value, { clicked: true })
  assert.equal(f.all('/disconnect').length, 0)
})

test('navigation to a different origin revokes the paired access', async t => {
  const f = fixture(t)
  await f.connect()
  f.navigate('https://different.test/')
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.polls[0].signal.aborted, true)
  assert.equal((await f.send('dem-web-status')).state, 'off')
})

test('loss of page injection access requires a fresh pairing', async t => {
  const f = fixture(t)
  await f.connect()
  f.chrome.scripting.executeScript = async () => { throw new Error('Cannot access this page') }
  f.polls[0].resolve(inspect('blocked'))
  await until(() => f.all('/disconnect').length === 1)
  const status = await f.send('dem-web-status')
  assert.equal(status.state, 'off')
  assert.ok(status.error)
})

test('a hung long poll times out and ends the session without retrying', async t => {
  const f = fixture(t)
  await f.connect()
  f.expirePoll()
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.all('/next').length, 1)
  assert.equal((await f.send('dem-web-status')).state, 'off')
})

test('revoking an in-flight pairing cannot start a poll when the reply arrives', async t => {
  const f = fixture(t, { deferConnect: true })
  const opening = f.send('dem-web-connect', { code, tabId: f.tab.id, windowId: f.tab.windowId, site: 'https://example.test' })
  await until(() => f.all('/connect').length === 1)
  assert.equal((await f.send('dem-web-disconnect')).state, 'off')
  f.pendingConnect.resolve({ ok: true })
  assert.equal((await opening).state, 'off')
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.all('/next').length, 0)
})

test('duplicate command ids are never executed twice', async t => {
  const f = fixture(t)
  await f.connect()
  await f.deliver(inspect('duplicated'))
  f.polls.at(-1).resolve(inspect('duplicated'))
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.injections.length, 1)
})

test('unrecognized commands cannot inject arbitrary code', async t => {
  const f = fixture(t)
  await f.connect()
  f.polls.at(-1).resolve({ id: 'unsafe', action: 'evaluate', code: 'alert(1)' })
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.injections.length, 0)
})

test('explicit revocation clears credentials and ends polling, also on network failure', async t => {
  const f = fixture(t)
  await f.connect()
  assert.equal((await f.send('dem-web-disconnect')).state, 'off')
  await until(() => f.all('/disconnect').length === 1)
  assert.equal(f.polls[0].signal.aborted, true)
  assert.equal(f.all('/next').length, 1)
  await t.test('failed connection requires a fresh pairing', async sub => {
    const broken = fixture(sub)
    await broken.connect()
    broken.polls[0].reject(new Error('network error'))
    await until(() => broken.all('/disconnect').length === 1)
    const status = await broken.send('dem-web-status')
    assert.equal(status.state, 'off')
    assert.ok(status.error)
    assert.equal(broken.all('/next').length, 1)
  })
})

function popupFixture() {
  const elements = new Map(), messages = []
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', textContent: '', hidden: false, disabled: false, dataset: {},
      listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback },
    })
    return elements.get(id)
  }
  let refresh, current = { state: 'off', site: 'https://example.test', tabId: 7, windowId: 3, error: '' }
  const context = vm.createContext({
    document: { getElementById: get },
    chrome: { runtime: { async sendMessage(message) {
      messages.push(JSON.parse(JSON.stringify(message)))
      if (message.type === 'dem-web-connect') current = { ...current, state: 'connected' }
      if (message.type === 'dem-web-disconnect') current = { ...current, state: 'off' }
      return current
    } } },
    setInterval(fn) { refresh = fn },
  })
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '..', 'web-popup.js'), 'utf8'), context)
  return { get, messages, refresh: () => refresh(), setStatus(value) { current = value } }
}

test('popup sends and erases the pairing code, shows the site and supports revocation', async () => {
  const f = popupFixture()
  await until(() => f.get('site').textContent === 'https://example.test')
  assert.equal(f.get('pairing').hidden, false)
  f.get('code').value = code
  const pairing = f.get('pairing').listeners.submit({ preventDefault() {} })
  assert.equal(f.get('code').value, '')
  await pairing
  assert.deepEqual(f.messages.at(-1), { type: 'dem-web-connect', code, tabId: 7, windowId: 3, site: 'https://example.test' })
  assert.equal(f.get('pairing').hidden, true)
  assert.equal(f.get('disconnect').hidden, false)
  await f.get('disconnect').listeners.click()
  assert.deepEqual(f.messages.at(-1), { type: 'dem-web-disconnect' })
  assert.equal(f.get('pairing').hidden, false)
  f.setStatus({ state: 'off', site: 'https://example.test', error: '<warning>' })
  await f.refresh()
  assert.equal(f.get('error').textContent, '<warning>')
})

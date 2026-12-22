'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { demAlicePage } = require('../alice-dom')
const { askInBackground } = require('../alice-window')

const home = 'https://alice.yandex.ru/'
const prompt = 'Тест "кавычки"\n`слово` ${данные}'
const invocation = '(' + demAlicePage.toString() + ')('
const ok = { ok:true }
const answer = { text:'Ответ Алисы' }

function browser(pages = [ok, ok, answer]) {
  const events = new EventEmitter()
  const scope = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler(fn) { this.permissions = fn },
    setPermissionCheckHandler(fn) { this.check = fn },
    webRequest: { onBeforeRequest(fn) { this.guard = fn } },
    clearStorageData:async () => { scope.cleared = true },
  })
  const seen = { scope, events, calls:[], progress:[], disposed:0 }
  class View extends EventEmitter {
    constructor(opts) {
      super()
      seen.view = this
      seen.opts = opts
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(fn) { this.popup = fn },
        setAudioMuted(muted) { seen.muted = muted },
        setFrameRate(fps) { seen.fps = fps },
        enableDeviceEmulation(params) {
          assert.ok(seen.ready)
          seen.viewport = params.viewSize
        },
        async loadURL(value) {
          assert.ok(seen.bounds.width > 0 && seen.bounds.height > 0)
          seen.url = value
          events.emit('load')
          if (seen.load) await seen.load()
          seen.ready = true
          this.emit('dom-ready')
        },
        isDestroyed() { return !!seen.disposed },
        close(options) {
          seen.closeOptions = options
          seen.disposed++
          this.emit('destroyed')
        },
        getURL:() => seen.url,
        isLoadingMainFrame:() => false,
        executeJavaScriptInIsolatedWorld:async (world, scripts) => {
          assert.equal(world, 10)
          assert.equal(scripts.length, 1)
          const code = scripts[0].code
          assert.ok(code.startsWith(invocation) && code.endsWith(')'))
          const args = JSON.parse(code.slice(invocation.length, -1))
          assert.deepEqual(Object.keys(args).sort(), ['op','prompt'])
          seen.calls.push(args)
          events.emit('script', args)
          const page = pages.length > 1 ? pages.shift() : pages[0]
          return typeof page === 'function' ? page(seen, args) : page
        },
      })
    }
    setBounds(bounds) { seen.bounds = bounds }
  }
  const session = { fromPartition(name, config) {
    assert.ok(name && !name.startsWith('persist:'))
    assert.equal(config.cache,false)
    seen.partition = name
    return scope
  } }
  seen.ctrl = new AbortController()
  seen.run = (value=prompt) => askInBackground({ WebContentsView:View, session }, value,
    seen.ctrl.signal, message=>seen.progress.push(message))
  return seen
}

test('submits one literal prompt through the existing Alice script in a detached, isolated background view', async () => {
  const wait = { wait:true }
  const f = browser([wait, ok, wait, ok, wait, s => { s.url = home + 'chat/123'; return answer }])
  assert.equal(await f.run(), answer.text)
  assert.deepEqual(f.calls, ['prepare','prepare','submit','submit','read','read'].map(op=>({op,prompt})))
  assert.ok(f.view)
  assert.equal(f.muted, true)
  assert.equal(f.closeOptions.waitForBeforeUnload, false)
  assert.ok(f.progress.every(message => !/окн[еоа]/i.test(message)))
  const prefs = f.opts.webPreferences
  assert.equal(prefs.session, f.scope)
  assert.equal(prefs.offscreen, true)
  assert.ok(f.fps > 0 && f.fps <= 30)
  assert.deepEqual(f.viewport, {width:f.bounds.width,height:f.bounds.height})
  assert.equal(prefs.disableDialogs, true)
  assert.equal(prefs.backgroundThrottling, false)
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.webSecurity, true)
  assert.ok(!prefs.preload && !prefs.webviewTag)
  assert.equal(f.disposed, 1)
  assert.ok(f.scope.cleared)
  assert.ok(f.progress.some(message => /Алис/.test(message)))
})

test('denies popup, download, permissions, other top-level origins and non-Yandex resources', async () => {
  const f = browser()
  f.load = () => {
    assert.equal(f.view.webContents.popup().action, 'deny')
    assert.equal(f.scope.check(), false)
    f.scope.permissions(null, 'geolocation', allowed => assert.equal(allowed, false))
    let downloaded = true
    f.scope.emit('will-download', { preventDefault() { downloaded = false } })
    assert.equal(downloaded, false)
    const check = (url, resourceType='mainFrame') => {
      let cancelled
      f.scope.webRequest.guard({ url, resourceType }, result => { cancelled = result.cancel })
      return cancelled
    }
    assert.equal(check(home), false)
    assert.equal(check('wss://alice.yandex.ru/','webSocket'),false)
    for (const url of ['ws://alice.yandex.ru/','wss://other.yandex.ru/','wss://alice.yandex.ru.evil.test/',
      'wss://me@alice.yandex.ru/','wss://alice.yandex.ru:444/']) assert.equal(check(url,'webSocket'),true,url)
    assert.equal(check('wss://alice.yandex.ru/'),true)
    assert.equal(check(home+'chat/123'), false)
    for (const host of ['yastatic.net','yandex.net','yandex.ru','ya.ru','yandexcloud.net','yandex.com','yandexcdn.net'])
      assert.equal(check('https://static.'+host+'/script.js','script'), false, host)
    for (const url of ['https://alice.yandex.ru.evil.test/','http://alice.yandex.ru/','https://user@alice.yandex.ru/',
      'https://alice.yandex.ru:444/','https://passport.yandex.ru/','file:///test','https://yandex.com/'])
      assert.equal(check(url), true, url)
    for (const url of ['http://yandex.ru/x','https://user@yandex.ru/x','https://evil.test/image',
      'https://yandex.ru.evil.test/x','https://yandex.ru:444/x','file:///test'])
      assert.equal(check(url,'image'), true, url)
    let prevented = false
    const event = { preventDefault() { prevented = true } }
    f.view.webContents.emit('will-navigate', event, 'https://other.invalid/')
    assert.ok(prevented)
    prevented = false
    f.view.webContents.emit('will-redirect', event, 'https://other.invalid/')
    assert.ok(prevented)
    // Denial tests are simulated; no real main-frame navigation occurs.
  }
  await f.run()
})

test('a failed background viewport setup stops before preparing the prompt', async () => {
  const f = browser()
  f.load = () => {
    f.view.webContents.enableDeviceEmulation = () => { throw Error('renderer unavailable') }
  }
  await assert.rejects(f.run(), { code:'failed' })
  assert.deepEqual(f.calls, [])
  assert.equal(f.disposed, 1)
  assert.ok(f.scope.cleared)
})

test('refuses to inject again after navigation or a failed submission', async () => {
  const changed = browser([s => { s.url = 'https://evil.test/'; return ok }])
  await assert.rejects(changed.run(), /[А-Яа-яЁё]/)
  assert.equal(changed.calls.length, 1)
  assert.equal(changed.disposed, 1)
  const failed = browser([ok, () => { throw Error('SENSITIVE_TEST_TEXT') }, ok, answer])
  await assert.rejects(failed.run(), error=>!error.message.includes('SENSITIVE_TEST_TEXT'))
  assert.deepEqual(failed.calls.map(call=>call.op), ['prepare','submit'])
  assert.equal(failed.disposed, 1)
})

test('site errors end the call with fixed messages for a background request', async () => {
  const messages = {
    login:'Алиса требует входа в аккаунт Яндекса.',
    captcha:'Алиса просит пройти проверку.',
    limit:'Достигнут лимит запросов Алисы.',
    busy:'Поле запроса Алисы уже заполнено.',
    changed:'Страница Алисы изменилась. Повторите запрос.',
    SENSITIVE_TEST_TEXT:'Не удалось получить ответ Алисы.',
  }
  for (const [error, message] of Object.entries(messages)) {
    const f = browser([{ error }])
    await assert.rejects(f.run(), value=>value.message === message &&
      value.code === (error === 'SENSITIVE_TEST_TEXT' ? 'failed' : error))
    assert.deepEqual(f.calls.map(call=>call.op), ['prepare'])
    assert.equal(f.disposed, 1)
  }
})

test('refuses an empty, oversized or malformed answer', async () => {
  for (const page of [{ text:'' }, { text:'x'.repeat(32001) }, { text:'x', extra:true }, {ok:true}]) {
    const f = browser([ok, ok, page])
    await assert.rejects(f.run())
    assert.equal(f.disposed, 1)
  }
  const boundary = browser([ok, ok, { text:'x'.repeat(32000) }])
  assert.equal((await boundary.run()).length, 32000)
})

test('cancellation interrupts pending load and pending isolated-world execution', async () => {
  const opening = browser()
  opening.load = () => new Promise(()=>{})
  const opened = once(opening.events, 'load')
  const loading = opening.run()
  await opened
  opening.ctrl.abort()
  await assert.rejects(loading)
  assert.equal(opening.disposed, 1)
  assert.ok(opening.scope.cleared)
  assert.equal(opening.calls.length, 0)

  const reading = browser([ok, ok, () => new Promise(()=>{})])
  const readStarted = new Promise(resolve=>reading.events.on('script', ({op})=>{ if (op === 'read') resolve() }))
  const pending = reading.run()
  await readStarted
  reading.ctrl.abort()
  await assert.rejects(pending)
  assert.equal(reading.disposed, 1)
  assert.ok(reading.scope.cleared)
})

test('the 115 second deadline also closes a stalled background page', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  const f = browser()
  f.load = () => new Promise(()=>{})
  const opened = once(f.events,'load')
  const pending = f.run()
  const rejected = assert.rejects(pending)
  await opened
  t.mock.timers.tick(114999)
  assert.equal(f.disposed, 0)
  t.mock.timers.tick(1)
  await rejected
  assert.equal(f.disposed, 1)
  assert.ok(f.scope.cleared)
})

test('destroying the view or losing its renderer interrupts outstanding operations', async () => {
  for (const close of [f=>f.view.webContents.close(), f=>f.view.webContents.emit('render-process-gone')]) {
    const f = browser([()=>new Promise(()=>{})])
    const started = once(f.events, 'script')
    const pending = f.run()
    await started
    close(f)
    await assert.rejects(pending)
    assert.equal(f.disposed, 1)
  }
})

test('failed cleanup cannot reuse an uncleaned temporary partition', async () => {
  const f = browser()
  f.scope.clearStorageData = async () => { throw Error('cleanup failed') }
  assert.equal(await f.run(), answer.text)
  const next = browser()
  assert.equal(await next.run(), answer.text)
  assert.notEqual(f.partition, next.partition)
})

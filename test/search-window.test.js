'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { searchYandex } = require('../search-window')
const url = 'https://yandex.ru/search/?text=' + encodeURIComponent('салон красоты')
const ready = { state:'ready', title:'Яндекс', text:'Улица Мира, 2', results:[] }

function browser(pages = [ready]) {
  const events = new EventEmitter()
  const scope = Object.assign(new EventEmitter(), {
    setPermissionRequestHandler(fn) { this.permissions = fn },
    setPermissionCheckHandler(fn) { this.check = fn },
    setDevicePermissionHandler(fn) { this.device = fn },
    webRequest: { onBeforeRequest(fn) { this.guard = fn } },
    clearStorageData:async () => { scope.cleared = true },
  })
  const seen = { scope, events, scripts:[], progress:[], disposed:0, shown:0 }
  class View extends EventEmitter {
    constructor(opts) {
      super()
      seen.view = this
      seen.opts = opts
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(fn) { this.popup = fn },
        setAudioMuted() {},
        setFrameRate(value) { seen.frameRate = value },
        enableDeviceEmulation(config) {
          seen.emulations ??= []
          seen.emulations.push(config)
          if (seen.emulationError) throw Error('emulation failed')
        },
        loadURL:async value => {
          seen.url = value
          this.webContents.emit('dom-ready')
          events.emit('load')
          if (seen.load) return seen.load()
        },
        isDestroyed:() => !!seen.disposed,
        close:() => { seen.disposed++; this.webContents.emit('destroyed') },
        getURL:() => seen.url,
        isLoadingMainFrame:() => false,
        executeJavaScriptInIsolatedWorld:async (world, scripts) => {
          assert.ok(world > 0 && world !== 999)
          seen.scripts.push(scripts[0].code)
          const page = pages.length > 1 ? pages.shift() : pages[0]
          return typeof page === 'function' ? page(seen) : page
        },
      })
    }
    setBounds(bounds) { seen.bounds = bounds }
  }
  const session = { fromPartition(name, config) {
    seen.partition=name
    assert.ok(name && !name.startsWith('persist:'))
    assert.equal(config.cache,false)
    return scope
  } }
  seen.ctrl = new AbortController()
  seen.run = (target=url) => searchYandex({ WebContentsView:View, session }, target, seen.ctrl.signal, ev=>seen.progress.push(ev))
  return seen
}

test('a search uses only a sandboxed unattached WebContentsView and waits for real delayed results', async () => {
  const f=browser([{state:'waiting'}, ready])
  assert.deepEqual(await f.run(),ready)
  const prefs=f.opts.webPreferences
  assert.equal(prefs.session,f.scope)
  assert.equal(prefs.nodeIntegration,false)
  assert.equal(prefs.contextIsolation,true)
  assert.equal(prefs.sandbox,true)
  assert.equal(prefs.offscreen,true)
  assert.equal(prefs.disableDialogs,true)
  assert.equal(f.frameRate,15)
  assert.equal(f.scope.device(),false)
  assert.deepEqual(f.emulations,[{
    screenPosition:'desktop',screenSize:{width:1160,height:800},viewSize:{width:1160,height:800},
    viewPosition:{x:0,y:0},deviceScaleFactor:1,scale:1,
  }])
  assert.ok(!prefs.preload && !prefs.webviewTag)
  assert.equal(f.opts.show,undefined)
  assert.equal(f.opts.parent,undefined)
  assert.deepEqual(f.bounds,{x:0,y:0,width:1160,height:800})
  assert.equal(f.scope.check(),false)
  let permission
  f.scope.permissions(null,'geolocation',ok=>{permission=ok})
  assert.equal(permission,false)
  assert.equal(f.view.webContents.popup().action,'deny')
  assert.equal(f.shown,0)
  assert.equal(f.disposed,1)
  assert.ok(f.scope.cleared)
  assert.ok(f.scripts.length>=2)
  assert.doesNotMatch(f.scripts[0],/салон красоты/)
})

test('loading text must settle and include links added by later snapshots', async () => {
  const loading={...ready,text:'Загружаем результаты…'}
  const first={...ready,results:[{title:'Первый',url:'https://first.test/',snippet:'Адрес'}]}
  const complete={...first,results:[...first.results,{title:'Второй',url:'https://second.test/',snippet:'Адрес'}]}
  const f=browser([loading,loading,first,complete,complete])
  assert.deepEqual(await f.run(),complete)
  assert.equal(f.scripts.length,5)
  assert.equal(f.disposed,1)
})

test('genuine text-only cards remain available after repeated reads', async () => {
  const f=browser([ready])
  assert.deepEqual(await f.run(),ready)
  assert.ok(f.scripts.length>=3)
})

test('continuously changing results have a bounded stabilization wait', async () => {
  let reads=0
  const changing=()=>({...ready,text:'Изменение '+ ++reads,results:[{title:'Первый',url:'https://first.test/',snippet:''}]})
  const f=browser([changing])
  const started=Date.now()
  const page=await f.run()
  assert.ok(reads>=3)
  assert.equal(page.text,'Изменение '+reads)
  assert.ok(Date.now()-started<3500)
  assert.equal(f.disposed,1)
})

test('cancellation and query changes interrupt stabilization after the first snapshot', async () => {
  const cancelled=browser([s=>{queueMicrotask(()=>s.ctrl.abort());return ready}])
  await assert.rejects(cancelled.run(),/отмен|останов|abort/i)
  assert.equal(cancelled.disposed,1)
  const changed=browser([ready,s=>{s.url=url+'other';return ready}])
  await assert.rejects(changed.run(),/адрес|страниц|запрос/i)
  assert.equal(changed.disposed,1)
})

test('captcha encountered during stabilization stops without interactive instructions', async () => {
  const f=browser([ready,{state:'captcha'},ready])
  await assert.rejects(f.run(),/CAPTCHA|капч|провер/i)
  assert.equal(f.disposed,1)
  assert.equal(f.shown,0)
  assert.doesNotMatch(JSON.stringify(f.progress),/пройти|окн|клик/i)
})

test('only a fixed Yandex search, not an arbitrary URL or a changed query, may reach extraction',async()=>{
  for (const unsafe of ['https://evil.test/search/?text=x','http://yandex.ru/search/?text=x',
    'https://person@yandex.ru/search/?text=x','https://yandex.ru/mail/?text=x',url+'&text=other',url+'&next=elsewhere']) {
    const f=browser()
    await assert.rejects(f.run(unsafe))
    assert.ok(!f.view)
  }
  const f=browser([s=>{s.url=url+'other';return ready}])
  await assert.rejects(f.run(),/адрес|страниц|запрос/i)
  assert.equal(f.disposed,1)
})

test('the isolated view blocks other main pages, insecure requests and unrelated resources',async()=>{
  const f=browser()
  f.load=()=>{
    const check=(url,resourceType='mainFrame')=>{
      let value
      f.scope.webRequest.guard({url,resourceType},result=>{value=result.cancel})
      return value
    }
    assert.equal(check(url),false)
    assert.equal(check('https://yandex.ru/showcaptcha?key=example'),false)
    assert.equal(check('https://yastatic.net/test.js','script'),false)
    for (const value of ['https://yandex.ru.evil.test/','http://localhost/','file:///test','https://ya.ru/account/','https://yandex.ru/mail/'])
      assert.equal(check(value),true,value)
    assert.equal(check('https://other.invalid/img','image'),true)
  }
  await f.run()
})

test('a CAPTCHA redirect terminates without reading or showing the challenge',async()=>{
  const f=browser()
  f.load=()=>{f.url='https://yandex.ru/showcaptcha?key=example'}
  await assert.rejects(f.run(),/CAPTCHA|капч|провер/i)
  assert.equal(f.scripts.length,0)
  assert.equal(f.shown,0)
  assert.equal(f.disposed,1)
})

test('cancellation interrupts a pending load and closes the web contents',async()=>{
  const f=browser()
  f.load=()=>new Promise(()=>{})
  const opened=once(f.events,'load')
  const result=f.run()
  await opened
  f.ctrl.abort()
  await assert.rejects(result,/отмен|останов|abort/i)
  assert.equal(f.disposed,1)
  assert.equal(f.scripts.length,0)
})
test('unavailable results do not turn into a model task',async()=>{
  const empty=browser([{state:'empty'}])
  await assert.rejects(empty.run(),/не наш|нет результат|ничего/i)
  assert.equal(empty.disposed,1)

})
test('a failed storage cleanup retires its partition and does not lose successful results',async()=>{
  const f=browser()
  f.scope.clearStorageData=async()=>{throw Error('cleanup failed')}
  assert.deepEqual(await f.run(),ready)
  const next=browser()
  assert.deepEqual(await next.run(),ready)
  assert.notEqual(f.partition,next.partition)
})
test('apostrophes in a real query survive URL canonicalization',async()=>{
  const f=browser()
  const address=new URL('https://yandex.ru/search/?text='+encodeURIComponent("O'Reilly книги")).href
  assert.deepEqual(await f.run(address),ready)
})


test('pending load times out and releases its Chromium contents',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=browser()
  f.load=()=>new Promise(()=>{})
  const opened=once(f.events,'load')
  const result=f.run()
  const rejected=assert.rejects(result,/вовремя|позже/)
  await opened
  t.mock.timers.tick(35000)
  await rejected
  assert.equal(f.disposed,1)
  assert.ok(f.scope.cleared)
})

test('downloads, popups, authentication and unrelated navigation stay blocked',async()=>{
  const f=browser([{state:'empty'}])
  f.load=()=>{
    const wc=f.view.webContents
    assert.equal(wc.popup().action,'deny')
    let prevented=0, credentials
    const event={preventDefault(){prevented++}}
    f.scope.emit('will-download',event)
    wc.emit('will-navigate',event,'https://evil.test/')
    wc.emit('login',event,{}, {}, (...args)=>{credentials=args})
    assert.equal(prevented,3)
    assert.deepEqual(credentials,[])
  }
  await assert.rejects(f.run(),/ничего/)
  assert.equal(f.disposed,1)
})

test('renderer failure interrupts a pending load and cleans storage',async()=>{
  const f=browser()
  f.load=()=>new Promise(()=>{})
  const opened=once(f.events,'load')
  const result=f.run()
  await opened
  f.view.webContents.emit('render-process-gone')
  await assert.rejects(result,/завершил/)
  assert.equal(f.disposed,1)
  assert.ok(f.scope.cleared)
})


test('device emulation is reapplied to a live renderer and ignored after disposal',async()=>{
  const f=browser([{state:'empty'}])
  f.load=()=>{f.view.webContents.emit('dom-ready')}
  await assert.rejects(f.run(),/ничего/)
  assert.equal(f.emulations.length,2)
  f.view.webContents.emit('dom-ready')
  assert.equal(f.emulations.length,2)
})

test('device emulation failure aborts before extraction and cleans the view',async()=>{
  const f=browser()
  f.emulationError=true
  await assert.rejects(f.run(),/настроить|подготовить|поиск/i)
  assert.equal(f.disposed,1)
  assert.equal(f.scripts.length,0)
  assert.ok(f.scope.cleared)
})

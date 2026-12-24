'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { createWebSession } = require('../web-session')

const site = 'https://example.test/menu'
const link = 'https://next.test/about'
const free = { profile:'alice-free', model:'alice-free' }
const pageId = randomUUID()
const next = () => new Promise(resolve => setImmediate(resolve))

function fixture(t, options = {}) {
  const views = [], scopes = [], loads = [], asks = [], prompts = [], commands = []
  const session = {
    fromPartition(name, settings) {
      const scope = Object.assign(new EventEmitter(), {
        name, settings,
        async resolveHost(host) {
          const addresses = options.addresses?.(host) || ['93.184.216.34']
          return {endpoints:addresses.map(address => ({address}))}
        },
        setPermissionRequestHandler(handler) { this.permission = handler },
        setPermissionCheckHandler(handler) { this.check = handler },
        setDevicePermissionHandler(handler) { this.device = handler },
        webRequest:{onBeforeRequest(handler) { scope.filter = handler }},
        async clearStorageData() { this.cleared = true },
      })
      scopes.push(scope)
      return scope
    },
  }
  class WebContentsView {
    constructor({ webPreferences }) {
      views.push(this)
      this.prefs = webPreferences
      const wc = this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(handler) { this.popup = handler },
        setAudioMuted(value) { this.muted = value },
        setFrameRate() {},
        enableDeviceEmulation(size) { this.size = size.viewSize },
        isDestroyed: () => !!wc.dead,
        close() { this.dead = true; this.emit('destroyed') },
        isLoadingMainFrame: () => false,
        getURL: () => wc.url, getTitle: () => 'Меню',
        async loadURL(url) {
          loads.push(url)
          wc.url = options.redirect || url
          wc.emit('dom-ready')
          return options.load?.(wc)
        },
        async executeJavaScriptInIsolatedWorld(world, scripts) {
          assert.ok(world > 0)
          assert.equal(scripts.length,1)
          assert.match(scripts[0].code,/function demPage/)
          const action = scripts[0].code.includes('"action":"inspect"') ? 'inspect' : 'click'
          commands.push(action)
          if (action === 'click') return { href: options.substitute || link }
          return {url:wc.url,pageId,title:'Меню',text:'Чай',elements:[{kind:'link',id:'1',label:'О нас',href:link}]}
        },
      })
    }
    setBounds(bounds) { this.bounds = bounds }
  }
  const web = createWebSession({
    WebContentsView, session, accounts:{visible:()=>[]},
    ask:async (details,signal) => { asks.push(details); return options.ask?.(details, signal) ?? true },
    askAlice:async text => { prompts.push(text); return options.answers?.shift() || '{"answer":"Чай"}' },
    emit:()=>{},
  })
  t.after(() => web.stop())
  const run = (text,signal=new AbortController().signal) => web.run({...free,text},signal)
  const open = () => run('Открой сайт ' + site)
  return {web,run,open,views,scopes,loads,asks,prompts,commands}
}

test('open creates only a detached, sandboxed Chromium guest without an extension or OS credentials',async t=>{
  const f=fixture(t)
  const result=await f.open()
  assert.match(result.text,/фонов/i)
  assert.doesNotMatch(result.text,/расширени|подключите/i)
  assert.equal(f.web.control,undefined)
  assert.deepEqual(f.loads,[site])
  assert.equal(f.prompts.length,0)
  const [v]=f.views, [scope]=f.scopes
  assert.ok(!scope.name.startsWith('persist:'))
  assert.equal(scope.settings.cache,false)
  assert.equal(v.prefs.session,scope)
  for(const key of ['sandbox','contextIsolation','webSecurity','offscreen','disableDialogs']) assert.equal(v.prefs[key],true,key)
  assert.equal(v.prefs.nodeIntegration,false)
  assert.equal(v.prefs.webviewTag,false)
  assert.equal(v.prefs.preload,undefined)
  assert.ok(v.bounds.width && v.webContents.size.height)
  assert.equal(v.webContents.muted,true)
  assert.equal(v.webContents.popup().action,'deny')
  assert.equal(scope.check(),false)
  assert.equal(scope.device(),false)
  scope.permission(null,'camera',ok=>assert.equal(ok,false))
  let prevented=0
  scope.emit('will-download',{preventDefault(){prevented++}})
  v.webContents.emit('login',{preventDefault(){prevented++}}, {}, {}, ()=>{prevented++})
  assert.equal(prevented,3)
  f.web.stop()
  assert.equal(v.webContents.dead,true)
  assert.equal(scope.cleared,true)
})

test('the web guest blocks unapproved cross-site navigation, unsafe URLs and local subrequests',async t=>{
  const f=fixture(t)
  await f.open()
  const check=(url,resourceType='mainFrame')=>new Promise(resolve=>
    f.scopes[0].filter({url,resourceType},result=>resolve(result.cancel)))
  assert.equal(await check(site),false)
  assert.equal(await check('https://cdn.example.test/photo.jpg','image'),false)
  assert.equal(await check(link),true)
  for (const url of ['file:///private','mailto:a@example.com','https://user:pass@example.test/page',
    'http://localhost:11434/api/tags','http://[::1]/','http://0.0.0.0/','http://192.168.0.2/','http://[::ffff:7f00:1]/']) {
    assert.equal(await check(url,'image'),true,url)
  }
  for(const event of ['will-navigate','will-redirect']){
    let prevented=false
    f.views[0].webContents.emit(event,{preventDefault(){prevented=true}},link)
    assert.equal(prevented,true)
  }
})
test('follow-up requests use the same page, with separate approval for every share and click',async t=>{
  const f=fixture(t,{answers:['{"click":"1"}','{"answer":"О нас"}']})
  await f.open()
  const answer=await f.run('/web Нажми «О нас» и опиши страницу')
  assert.equal(answer.text,'О нас')
  assert.deepEqual(f.loads,[site,link])
  assert.deepEqual(f.commands,['inspect','click','inspect'])
  assert.deepEqual(f.asks.map(a=>a.web),['open','share','click','share'])
  assert.equal(f.asks[3].site,'https://next.test')
  assert.match(f.asks[1].server,/alice.yandex.ru/)
  assert.equal(f.prompts.length,2)
  assert.equal(f.views.length,1)
})
test('a different link cannot replace the approved one',async t=>{
  const f=fixture(t,{answers:['{"click":"1"}'],substitute:'https://other.invalid/'})
  await assert.rejects(f.run('/web открой '+site+' и нажми «О нас»'),/нажатие/i)
  assert.deepEqual(f.loads,[site])
  assert.equal(f.prompts.length,1)
})
test('a new address retires the previous session and a cross-site redirect is rejected',async t=>{
  const options={}, f=fixture(t,options)
  await f.open()
  options.redirect='https://substitute.test/'
  await assert.rejects(f.run('/web открой '+link+' и прочитай страницу'),/сайт|адрес|страниц/i)
  assert.equal(f.views.length,2)
  assert.ok(f.views.every(v=>v.webContents.dead))
  assert.ok(f.scopes.every(s=>s.cleared))
  assert.equal(f.prompts.length,0)
  await assert.rejects(f.run('/web прочитай страницу'),/укажите адрес/i)
})
test('no URL without a current page gives actionable help instead of waiting for a code',async t=>{
  const f=fixture(t)
  await assert.rejects(f.run('/web прочитай страницу'),/укажите адрес/i)
  assert.equal(f.views.length,0)
  assert.equal(f.prompts.length,0)
})
test('cancellation during the opening prompt prevents a late approval from opening a site',async t=>{
  const controller = new AbortController()
  const f=fixture(t,{ask(){controller.abort();return true}})
  await assert.rejects(f.run('Открой сайт '+site,controller.signal),/Остановлено/)
  assert.deepEqual(f.loads,[])
})
test('abort closes a hung guest immediately and does not send its content',async t=>{
  const f=fixture(t,{load:()=>new Promise(()=>{})})
  const controller=new AbortController()
  const result=f.run('Открой сайт '+site,controller.signal)
  await next()
  assert.equal(f.views.length,1)
  controller.abort()
  await assert.rejects(result,/Остановлено/)
  assert.equal(f.views[0].webContents.dead,true)
  assert.equal(f.scopes[0].cleared,true)
  assert.equal(f.prompts.length,0)
})
test('stop while reviewing the data prevents transfer to the model',async t=>{
  const f=fixture(t,{ask:({web})=>{if(web==='share') f.web.stop(); return true}})
  await assert.rejects(f.run('/web открой '+site+' и прочитай страницу'),/Остановлено/)
  assert.equal(f.prompts.length,0)
  assert.equal(f.views[0].webContents.dead,true)
})
test('a renderer crash while reviewing a click prevents the click',async t=>{
  const f=fixture(t,{answers:['{"click":"1"}'],ask:({web})=>{
    if(web==='click') f.views[0].webContents.emit('render-process-gone')
    return true
  }})
  await assert.rejects(f.run('/web открой '+site+' и нажми «О нас»'),/страниц|процесс|браузер/i)
  assert.deepEqual(f.commands,['inspect'])
  assert.equal(f.views[0].webContents.dead,true)
})
test('the guest expires after 15 minutes without a browser task',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture(t)
  await f.open()
  t.mock.timers.tick(15*60*1000)
  assert.equal(f.views[0].webContents.dead,true)
  await assert.rejects(f.run('/web прочитай страницу'),/укажите адрес/i)
})
test('free Alice is never sent recognizable secrets and is not substituted for an unavailable account',async t=>{
  const f=fixture(t)
  await f.open()
  await assert.rejects(f.run('/web прочитай страницу, пароль: abc123'),/секрет/i)
  await assert.rejects(f.web.run({profile:'lost',model:'other',text:'/web прочитай страницу'},new AbortController().signal),/модель/i)
  assert.equal(f.prompts.length,0)
})

test('DNS checks block private endpoints, mixed answers and failed lookups, including subresources',async t=>{
  let answers
  const f=fixture(t,{addresses(host) {
    assert.equal(host,'assets.example.test')
    if(!answers) throw Error('DNS')
    return answers
  }})
  await f.open()
  const check=()=>new Promise(resolve=>f.scopes[0].filter(
    {url:'https://assets.example.test/image',resourceType:'image'},result=>resolve(result.cancel)))
  for(const addresses of [null,[],['127.0.0.1'],['::1'],['169.254.169.254'],
    ['93.184.216.34','192.168.0.2'],['fd12::2'],['::ffff:7f00:1'],['0.0.0.0']]) {
    answers=addresses
    assert.equal(await check(),true,JSON.stringify(addresses))
  }
  answers=['93.184.216.34','2606:2800:220:1:248:1893:25c8:1946']
  assert.equal(await check(),false)
})
test('a follow-up request pauses the page expiry timer while the user reviews a snapshot',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture(t,{ask:({web})=>{if(web==='share') t.mock.timers.tick(2000);return true}})
  await f.open()
  t.mock.timers.tick(15*60*1000-1000)
  assert.equal((await f.run('/web прочитай страницу')).text,'Чай')
  assert.equal(f.views[0].webContents.dead,undefined)
  t.mock.timers.tick(15*60*1000)
  assert.equal(f.views[0].webContents.dead,true)
})

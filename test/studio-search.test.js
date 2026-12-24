'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { runInNewContext } = require('node:vm')
const { createHash } = require('node:crypto')
const { createImageSearch } = require('../studio-search')

const base = 'https://yandex.ru/images/search'
const photo = name => 'https://news.example.org/gallery/' + name + '.jpg'
const thumb = n => 'https://avatars.mds.yandex.net/i?id=' + String(n).padStart(40, 'a') + '-8255800-images-thumbs&n=13'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64')
function data(width) {
  const b = Buffer.from(png)
  b.writeUInt32BE(width, 16)
  return b
}
function response(url, bytes, mime = 'image/png') {
  const r = new Response(bytes, { headers:{'Content-Type':mime} })
  Object.defineProperty(r, 'url', {value:url})
  return r
}
function hit(n, extra={}) {
  return { title:'Озеро ' + n, source:photo(n), preview:thumb(n), ...extra }
}
const hits = (n, start=1) => Array.from({length:n}, (_, i) => hit(start + i))

// Exercise the serialized DOM reader as well as main-process validation. Only
// Electron and the public search page are replaced, without an external server.
function anchor(item, url) {
  const href = new URL(url)
  href.searchParams.set('img_url',item.source)
  href.searchParams.set('pos','1')
  const img = {
    alt:item.title, src:item.preview, currentSrc:item.preview, width:480, height:320,
    naturalWidth:480, naturalHeight:320, getAttribute(k) { return this[k] || null },
  }
  return {
    href:item.href || href.href, title:item.description || '',
    closest:sel => item.ad && /Adv|Advert|[Pp]romo/.test(sel) ? {} : null,
    getAttribute(k) { return this[k] || null },
    querySelector:sel => sel.includes('img') ? img : null,
  }
}
function browser(options={}) {
  const state = {pages:[], downloads:[], scopes:[], events:new EventEmitter(), closed:0}
  const session = {fromPartition(name, settings) {
    const scope = Object.assign(new EventEmitter(), {
      name, settings,
      setPermissionRequestHandler(handler) { this.permissions = handler },
      setPermissionCheckHandler(handler) { this.check = handler },
      setDevicePermissionHandler(handler) { this.device = handler },
      webRequest:{onBeforeRequest(handler) { scope.guard = handler }},
      allowed(url, resourceType, method='GET') {
        let response
        this.guard({url, resourceType, method}, r => { response = r })
        return response?.cancel === false
      },
      async clearStorageData() { this.cleared = true },
      async fetch(url, init) {
        state.downloads.push({url,init,allowed:scope.allowed(url,'other'),arbitrary:scope.allowed(thumb(999),'other')})
        state.events.emit('download')
        if (options.fetch) return options.fetch(url,init)
        const id = Number(new URL(url).searchParams.get('id').split('-')[0].replace(/^a+/,''))
        return response(url,data(id))
      },
    })
    state.scopes.push(scope)
    return scope
  }}
  class View {
    constructor({webPreferences:prefs}) {
      state.prefs = prefs
      const wc = state.wc = this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(handler) { state.popup = handler },
        setAudioMuted(flag) { state.muted = flag },
        setFrameRate() {}, enableDeviceEmulation() {},
        getUserAgent:()=>'Chromium', setUserAgent() {},
        isDestroyed:()=>!!wc.dead,
        isLoadingMainFrame:()=>false,
        close() { wc.dead=true;state.closed++;wc.emit('destroyed') },
        getURL:()=>wc.url,
        async loadURL(url) {
          wc.url=url
          state.pages.push(url)
          state.events.emit('load')
          wc.emit('dom-ready')
          return options.load?.(wc,prefs.session,url)
        },
        async executeJavaScriptInIsolatedWorld(world,scripts) {
          state.world=world
          state.events.emit('read')
          if (options.read) return options.read(wc)
          const page = Number(new URL(wc.url).searchParams.get('p'))
          const rows = options.rows ? options.rows(page) : hits(16)
          const document = {
            title: options.challenge ? 'Вы не робот?' : 'Яндекс Картинки',
            body:{innerText:options.empty?'По вашему запросу ничего не нашлось':''},
            querySelector:s=>options.challenge && /captcha/i.test(s) ? {} : null,
            querySelectorAll:s=>s.includes('img_url') ? rows.map(item=>anchor(item,wc.url)) : [],
          }
          return structuredClone(runInNewContext(scripts[0].code,{document, location:new URL(wc.url),URL}))
        },
      })
    }
    setBounds(bounds) { state.bounds=bounds }
  }
  state.search=createImageSearch({session,WebContentsView:View,downloadOriginal:options.downloadOriginal})
  return state
}

test('the first navigation opens Yandex Images with the exact approved phrase in either mode',async()=>{
  for(const which of ['photo','slide']){
    const f=browser({load(){throw Error('offline')}})
    const find=which==='photo'?f.search:f.search.candidates
    await assert.rejects(find('Горное озеро Альп на закате'))
    const address=new URL(f.pages[0])
    assert.equal(address.origin+address.pathname,base)
    assert.equal(address.searchParams.get('text'),'Горное озеро Альп на закате')
    assert.equal(f.pages.length,1)
  }
})
test('standalone photos visit only Yandex Images, then load three Yandex previews in Chromium',async()=>{
  const f=browser()
  const results=await f.search(' озеро Байкал ')
  assert.equal(f.pages.length,1)
  const url=new URL(f.pages[0])
  assert.equal(url.origin+url.pathname,base)
  assert.deepEqual([...url.searchParams],[['text','озеро Байкал']])
  assert.deepEqual(results.map(r=>r.title),['Озеро 1','Озеро 2','Озеро 3'])
  assert.deepEqual(results.map(r=>r.source),[photo(1),photo(2),photo(3)])
  assert.match(results[0].credit,/Яндекс Картинк/)
  assert.doesNotMatch(results[0].credit,/CC BY|Public domain/i)
  assert.deepEqual(results[0].data,png)
  assert.deepEqual(f.downloads.map(d=>d.url),[thumb(1),thumb(2),thumb(3)])
  for(const d of f.downloads){
    assert.equal(d.allowed,true)
    assert.equal(d.arbitrary,false)
    assert.equal(d.init.redirect,'error')
    assert.equal(d.init.credentials,'omit')
    assert.equal(d.init.referrerPolicy,'no-referrer')
  }
  assert.equal(f.world,10)
  assert.equal(f.closed,1)
  assert.ok(f.scopes.every(s=>s.cleared && !s.name.startsWith('persist:') && s.settings.cache===false))
})
test('unattached guest has no preload, denies popups, devices, downloads and third-party traffic',async()=>{
  let policy
  const f=browser({load(wc,s,url){
    let prevented=0
    const event={preventDefault(){prevented++}}
    s.emit('will-download',event)
    wc.emit('login',event,{}, {},()=>{})
    wc.emit('will-navigate',event,'https://unrelated.example.org/')
    policy={prevented,main:s.allowed(url,'mainFrame'),static:s.allowed('https://yastatic.net/a.js','script'),
      rejected:[s.allowed(url,'mainFrame','POST'),s.allowed('https://yandex.ru/search/?text=else','mainFrame'),
        s.allowed('https://commons.wikimedia.org/w/api.php','xhr'),s.allowed(photo(1),'image'),
        s.allowed('https://yastatic.net.attacker.com/x.js','script'),s.allowed('http://127.0.0.1/','xhr'),
        s.allowed('https://yandex.ru/images/search?text=other','mainFrame')]}
  }})
  await f.search.candidates('вулкан')
  assert.equal(policy.prevented,3)
  assert.ok(policy.main && policy.static)
  assert.ok(policy.rejected.every(x=>x===false))
  for(const key of ['sandbox','contextIsolation','webSecurity','offscreen','disableDialogs']) assert.equal(f.prefs[key],true,key)
  assert.equal(f.prefs.nodeIntegration,false)
  assert.equal(f.prefs.webviewTag,false)
  assert.equal(f.prefs.preload,undefined)
  assert.equal(f.muted,true)
  assert.ok(f.bounds.width>0 && f.bounds.height>0)
  assert.equal(f.popup().action,'deny')
  const [s]=f.scopes
  assert.equal(s.check(),false)
  assert.equal(s.device(),false)
  s.permissions(null,'geolocation',ok=>assert.equal(ok,false))
})
test('source links stay private during ranking; drop Commons results, sponsored cards and untrusted preview addresses',async()=>{
  const f=browser({rows:()=>[
    hit(1,{source:'https://upload.wikimedia.org/wikipedia/commons/thumb/a.jpg'}),
    hit(2,{source:'https://commons.wikimedia.org/wiki/File:x.png'}),
    hit(3,{preview:'https://avatars.mds.yandex.net.evil.com/i?id=attacker&n=13'}),
    hit(4,{preview:'https://avatars.mds.yandex.net/i?id=abc&url=http://localhost/'}),
    hit(5,{source:'http://127.0.0.1/hidden.jpg'}),hit(6,{ad:true}),
    hit(7,{href:'https://outside.example.org/?img_url='+encodeURIComponent(photo(7))}),
    hit(8,{source:'javascript:alert(1)'}),hit(9,{source:'https://alice:pwd@site.net/file.jpg'}),
    hit(10,{preview:photo(10)}),hit(11,{source:'https://upload.wikimedia.org./photo.jpg'}),
    hit(12,{source:photo(12)+'?token=SECRET#part', title:'Байкал\u202e   зимой',description:'Вода https://secret.org/path'}),
    ...hits(12,13),
  ]})
  const pool=await f.search.candidates('Байкал')
  assert.equal(pool.length,10)
  assert.equal(pool[0].source,photo(12))
  assert.equal(pool[0].title,'Байкал зимой')
  assert.doesNotMatch(JSON.stringify(pool),/SECRET|secret.org|avatars\.mds|wikimedia|javascript:/)
  assert.equal(pool[0].width,480)
  assert.equal(pool[0].height,320)
  assert.equal(f.downloads.length,0)
})
test('empty result never triggers another provider or shorter query',async()=>{
  const f=browser({rows:()=>[],empty:true})
  const phrase='Озеро Байкал зимой у острова Ольхон'
  assert.deepEqual(await f.search(phrase),[])
  assert.deepEqual(f.pages.map(u=>new URL(u).searchParams.get('text')),[phrase])
  assert.equal(f.downloads.length,0)
})
test('CAPTCHA stops the search without revealing the page or switching providers', async()=>{
  for (const options of [{challenge:true},{load(wc){wc.url='https://yandex.ru/showcaptcha?retpath=test'}}]){
    const f=browser(options)
    await assert.rejects(f.search('Etna'),/CAPTCHA/)
    assert.equal(f.closed,1)
    assert.equal(f.downloads.length,0)
    assert.equal(f.pages.length,1)
  }
})
test('a different query after loading or during extraction is never used',async()=>{
  for(const options of [{load(wc){wc.url=base+'?text=other'}},{read(wc){wc.url=base+'?text=other'; return {state:'ready',items:hits(10)}}}]){
    const f=browser(options)
    await assert.rejects(f.search('Etna'),/Яндекс|запрос|адрес/)
    assert.equal(f.downloads.length,0)
    assert.equal(f.closed,1)
  }
})
test('unsafe or cancelled inputs never start a guest, network errors remain distinct from empty results', async()=>{
  const f=browser({load:()=>{throw Error('offline')}})
  for(const query of ['https://outside.invalid','x'.repeat(241),'/?','test\nsecret','www.example.com'])
    await assert.rejects(f.search(query),/ключевые слова/i)
  await assert.rejects(f.search('volcano',AbortSignal.abort()),{name:'AbortError'})
  assert.equal(f.pages.length,0)
  await assert.rejects(f.search('volcano'),/Яндекс/)
  assert.equal(f.closed,1)
})
test('abort closes the hidden view even during a pending DOM read',async()=>{
  const f=browser({read:()=>new Promise(()=>{})})
  const ctrl=new AbortController()
  const started=once(f.events,'read')
  const pending=f.search('Байкал',ctrl.signal)
  await started
  ctrl.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(f.closed,1)
  assert.equal(f.downloads.length,0)
})
test('a stalled page is destroyed at the search deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=browser({load:()=>new Promise(()=>{})})
  const pending=f.search('volcano')
  t.mock.timers.tick(30000)
  await assert.rejects(pending,/вовремя/)
  assert.equal(f.closed,1)
})
test('renderer failure releases the guest without retrying another service',async()=>{
  const f=browser({load(wc){wc.emit('render-process-gone');return new Promise(()=>{})}})
  await assert.rejects(f.search('Этна'),/Яндекс/)
  assert.equal(f.closed,1)
  assert.equal(f.pages.length,1)
})
test('history and duplicate exclusions precede the ten candidate limit and stay out of query text',async()=>{
  const excluded=new Set(Array.from({length:36},(_,i)=>photo(i+1)))
  const f=browser({rows:page=>hits(12,page*12+1)})
  const pool=await f.search.candidates('Этна на рассвете',undefined,excluded)
  assert.equal(pool.length,10)
  assert.equal(pool[0].source,photo(37))
  assert.deepEqual(f.pages.map(u=>Number(new URL(u).searchParams.get('p'))),[0,1,2,3])
  assert.ok(f.pages.every(u=>new URL(u).searchParams.get('text')==='Этна на рассвете' && !u.includes('gallery')))
  assert.equal(excluded.size,36)
})
test('repeating pages are bounded; edited copies and duplicate thumbnails are filtered',async()=>{
  const rows=[hit(1,{source:photo('lake_edited')}),hit(2),hit(3,{source:photo('2_(cropped)')}),hit(4,{preview:thumb(2)}),hit(5)]
  const f=browser({rows:()=>rows})
  const pool=await f.search.candidates('Lake',undefined,new Set([photo('lake')]))
  assert.deepEqual(pool.map(r=>r.source),[photo(2),photo(5)])
  assert.ok(f.pages.length<=4)
})
test('only validated entries from this instance can download; preserve ranking and reserve order',async()=>{
  const f=browser()
  const pool=await f.search.candidates('Mount Etna')
  const [untrusted]=await browser().search.candidates('Mount Etna')
  assert.ok(Object.isFrozen(pool[0]))
  assert.deepEqual(await f.search.download([untrusted,{...pool[0]}]),[])
  assert.deepEqual(await f.search.download(pool,undefined,0),[])
  assert.equal(f.downloads.length,0)
  const results=await f.search.download([pool[4],pool[4],pool[2],pool[0],pool[1]])
  assert.deepEqual(results.map(r=>r.source),[photo(5),photo(3),photo(1)])
  assert.deepEqual(f.downloads.map(d=>d.url),[thumb(5),thumb(3),thumb(1)])
})
test('rejects redirects, unexpected MIME, bad signatures, too many pixels, and streamed oversize data',async()=>{
  const f=browser({fetch(url){
    if(url===thumb(1))return response(thumb(2),png)
    if(url===thumb(2))return response(url,png,'image/jpeg')
    if(url===thumb(3))return response(url,Buffer.from('<html>'))
    if(url===thumb(4))return response(url,data(5000))
    if(url===thumb(5))return response(url,Buffer.concat([png,Buffer.alloc(1)]))
    if(url===thumb(6))return response(url,png,'image/svg+xml')
    return response(url,data(7))
  }})
  const pool=await f.search.candidates('вулкан')
  const results=await f.search.download(pool,undefined,png.length)
  assert.deepEqual(results.map(r=>r.source),[photo(7)])
  assert.deepEqual(results[0].data,data(7))
})
test('old and duplicated photo bytes are excluded even when the Yandex source changes',async()=>{
  const hash=createHash('sha256').update(png).digest('hex')
  const excluded=new Set([hash])
  const f=browser({fetch(url){return response(url,data(url===thumb(1)?1:url===thumb(2)||url===thumb(3)?2:3))}})
  const pool=await f.search.candidates('Etna')
  const results=await f.search.download(pool,undefined,png.length,excluded)
  assert.deepEqual(results.map(r=>r.source),[photo(2),photo(4)])
  assert.deepEqual([...excluded],[hash])
  assert.ok(f.downloads.every(d=>!d.url.includes(hash)))
})
test('cancelling a Chromium download closes the session and prevents reserve requests',async()=>{
  const f=browser({fetch:()=>new Promise(()=>{})})
  const pool=await f.search.candidates('Etna')
  const ctrl=new AbortController()
  const started=once(f.events,'download')
  const pending=f.search.download(pool,ctrl.signal)
  await started
  ctrl.abort()
  await assert.rejects(pending,{name:'AbortError'})
  assert.equal(f.downloads[0].init.signal.aborted,true)
  assert.equal(f.downloads.length,1)
  assert.ok(f.scopes.every(s=>s.cleared))
})

test('Chromium can omit Response.url on success, never accept a redirected response',async()=>{
  const f=browser({fetch(url){
    const changed=url===thumb(1)
    const result=new Response(data(changed?1:2),{headers:{'Content-Type':'image/png'}})
    Object.defineProperty(result,'redirected',{value:changed})
    return result
  }})
  const results=await f.search('Байкал')
  assert.deepEqual(results.map(r=>r.source),[photo(2)])
  assert.ok(f.downloads.every(d=>d.allowed && !d.arbitrary && d.init.redirect==='error'))
})

test('distinct dynamic publisher URLs keep unique preview references without leaking query parameters',async()=>{
  const f=browser({rows:()=>[hit(1,{source:'https://news.example.org/image?id=1&token=SECRET'}),
    hit(2,{source:'https://news.example.org/image?id=2&token=SECRET'}),...hits(10,3)]})
  const pool=await f.search.candidates('Байкал')
  assert.deepEqual(pool.slice(0,2).map(i=>i.source),[thumb(1),thumb(2)])
  assert.match(pool[0].credit,/news\.example\.org/)
  assert.doesNotMatch(JSON.stringify(pool),/SECRET/)
  assert.equal(f.downloads.length,0)
})

test('only actual preview objects unlock signed original URLs, without exposing parameters to the UI or model',async()=>{
  const requested=[]
  const source='https://news.example.org/photo?id=1&token=secret#unused'
  const f=browser({
    rows:()=>[hit(1,{source}),...hits(10,2)],
    downloadOriginal:async (url,signal)=>{ requested.push([url,signal]); return data(5300) },
  })
  const pool=await f.search.candidates('Байкал')
  const results=await f.search.download(pool)
  assert.doesNotMatch(JSON.stringify({pool,results}),/token|secret/)
  const ctrl=new AbortController()
  for (const hit of [pool[0],{...results[0]},(await browser().search('зима'))[0]])
    await assert.rejects(f.search.original(hit,ctrl.signal))
  assert.equal(requested.length,0)
  assert.deepEqual(await f.search.original(results[0],ctrl.signal),data(5300))
  assert.deepEqual(requested,[[source.split('#')[0],ctrl.signal]])
  assert.deepEqual(f.downloads.map(d=>d.url),[thumb(1),thumb(2),thumb(3)])
  ctrl.abort()
  await assert.rejects(f.search.original(results[0],ctrl.signal),{name:'AbortError'})
  assert.equal(requested.length,1)
})

test('an original that resolves to a tracking pixel cannot silently replace a larger chosen photo', async()=>{
  const f=browser({downloadOriginal:async()=>png})
  const options=await f.search('Этна')
  await assert.rejects(f.search.original(options[2],new AbortController().signal),/оригинал/i)
})

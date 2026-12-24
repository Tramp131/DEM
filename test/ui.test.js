'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// Load the production renderer scripts in their actual order and shared scope.
// Substitute only the DOM, external Markdown libraries and Electron bridge.
async function fixture() {
  const elements = new Map(), sent = [], saved = [], decisions = [], handlers = {}
  let updates, parsed = 0
  function element() {
    const children = [], nodes = new Map()
    return {
      value: '', children, style: {}, classList: { toggle() {} },
      focus() {}, scrollHeight: 10, clientHeight: 1, scrollTop: 0,
      showModal() { this.open = true }, close() { this.open = false },
      addEventListener() {}, removeEventListener() {},
      replaceChildren(...items) { children.splice(0, children.length, ...items) },
      append(...items) { children.push(...items) },
      querySelectorAll: () => [],
      querySelector(name) {
        if (!nodes.has(name)) nodes.set(name, element())
        return nodes.get(name)
      },
    }
  }
  function get(name) {
    if (!elements.has(name)) elements.set(name, element())
    return elements.get(name)
  }
  const document = {
    body: element(), querySelector: get, getElementById: x => get('#' + x),
    querySelectorAll(name) {
      if (name === '.item')
        return [...get('#history').innerHTML.matchAll(/class="item /g)].map((_, i) => {
          const row = get('row' + i)
          row.firstChild = get('title' + i)
          row.lastChild = get('menu' + i)
          return row
        })
      if (name === '#modelResults .entry')
        return [...get('#modelResults').innerHTML.matchAll(/class="entry /g)].map((_, i) => get('modelRow' + i))
      if (name === '#tree button')
        return [...get('#tree').innerHTML.matchAll(/<button/g)].map((_, i) => get('file' + i))
      return []
    },
    createElement: element, createTextNode: x => x,
    addEventListener(name, fn) { handlers[name] = fn },
  }
  const profile = { id: 'local', type: 'ollama', name: 'Test', url: 'http://localhost:11434', models: ['x'] }
  const state = {
    chats: ['A', 'B'].map(id => ({
      id, title: id, roleId: 'dem', messages: [{ role: 'user', text: 'chat ' + id }],
      route: 'ollama|http://localhost:11434|local',
    })),
    customRoles: [], current: 'A', server: 'local', model: 'x',
  }
  const dem = {
    onUpdate(fn) { updates = fn }, onUpdater() {}, terminalInfo: async () => '/fake',
    load: async () => ({ state, profiles: [profile], presets: [] }),
    persist: async x => saved.push(structuredClone(x)),
    updateState: async () => ({ state: 'none' }),
    chat: async data => {
      sent.push(structuredClone(data.history))
      return { text: 'test answer', steps: [], done: true }
    },
  }
  const context = vm.createContext({
    document, window: { addEventListener() {} }, dem, icons: {}, URL, structuredClone, crypto,
    clearTimeout, setTimeout, confirm: () => decisions.shift() ?? true,
    marked: { parse(x) { parsed++; return x } }, DOMPurify: { sanitize: x => x },
  })
  const run = script => vm.runInContext(script, context)
  const read = name => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8')
  let boot
  for (const [, name] of read('index.html').matchAll(/<script defer src="([^"]+)"/g)) {
    if (name.startsWith('vendor/')) continue
    const result = run(read(name))
    if (name === 'ui.js') boot = result
  }
  await boot
  const visible = () => get('#messages').children.flatMap(x => x.children)
  return { get, sent, saved, dem, decisions, handlers, run, visible, updates, parsed: () => parsed }
}

test('switching and starting chats render the same context that will be sent', async () => {
  const { get, sent, saved, visible } = await fixture()
  assert.deepEqual(visible(), ['chat A'])
  get('title1').onclick()
  assert.deepEqual(visible(), ['chat B'])
  assert.ok(!JSON.stringify(saved.at(-1)).includes('chat A'))
  get('#prompt').value = 'next'
  await get('#send').onclick()
  assert.deepEqual(sent[0].map(x => x.content), ['chat B', 'next'])
  assert.deepEqual(visible(), ['chat B', 'next'])
  get('#new').onclick()
  assert.deepEqual(visible(), [])
})

test('declining draft removal preserves chat, draft and selection', async () => {
  const { get, decisions, run } = await fixture()
  get('#prompt').value = 'draft'
  get('menu0').onclick()
  decisions.push(true, false)
  get('#delete').onclick()
  assert.equal(run('current()?.id'), 'A')
  assert.equal(get('#prompt').value, 'draft')
  assert.equal(run('state.chats.length'), 2)
  decisions.push(true, true)
  get('#delete').onclick()
  assert.equal(run('state.chats.length'), 1)
  assert.equal(run('state.current'), undefined)
  assert.equal(get('#prompt').value, '')
})

test('Ctrl+K uses the physical code in any keyboard layout', async () => {
  const { handlers, get } = await fixture()
  handlers.keydown({ ctrlKey: true, code: 'KeyK', key: 'л', preventDefault() {} })
  assert.match(get('#modal').innerHTML || '', /Выбор модели/)
})

test('streamed fragments are plain text until the final Markdown pass', async () => {
  const { get, dem, updates, parsed, run } = await fixture()
  dem.chat = async () => {
    const start = parsed()
    updates({ text: '<img>' })
    run('repaint()')
    updates({ text: ' **ok**' })
    run('repaint()')
    assert.equal(parsed(), start)
    return { text: '<img> **ok**', steps: [], done: true }
  }
  get('#prompt').value = 'stream'
  await get('#send').onclick()
  assert.equal(run('current().messages.at(-1).error'), undefined)
  assert.equal(get('#messages').children.at(-1).querySelector('.markdown').innerHTML, '<img> **ok**')
})

test('tree pagination reaches the next files and returns to the first page', async () => {
  const { get, dem, run } = await fixture()
  const page = offset => ({
    items: [{ name: offset ? 'last.txt' : 'first.txt', path: 'example' }],
    nextOffset: offset ? null : 400,
  })
  dem.folder = async () => ({ root: '/example', ...page(0) })
  dem.list = async ({ offset }) => page(offset)
  await run('chooseFolder()')
  assert.match(get('#tree').innerHTML, /first.txt/)
  await get('file1').onclick()
  assert.match(get('#tree').innerHTML, /last.txt/)
  await get('file0').onclick()
  assert.match(get('#tree').innerHTML, /first.txt/)
})

test('Stop during the first save prevents submission to the model', async () => {
  const { get, dem, sent, run } = await fixture()
  const gate = Promise.withResolvers()
  dem.persist = async () => gate.promise
  dem.stop = async () => {}
  get('#prompt').value = 'cancel'
  const turn = get('#send').onclick()
  await get('#send').onclick()
  gate.resolve()
  await turn
  assert.deepEqual(sent, [])
  assert.equal(run('current().messages.at(-1).error'), 'Остановлено')
})

test('closing while streaming confirms the final save before acknowledging the request', async () => {
  const { get, dem, updates, saved } = await fixture()
  const started = Promise.withResolvers(), stopped = Promise.withResolvers()
  const acks = []
  dem.closeReady = reply => acks.push(reply)
  dem.chat = async () => {
    updates({ text: 'Частичный ответ' })
    started.resolve()
    return stopped.promise
  }
  get('#prompt').value = 'start'
  const turn = get('#send').onclick()
  await started.promise
  const closing = updates({ prepareClose: 'token' })
  assert.equal(acks.length, 0)
  stopped.resolve({ text: 'Частичный ответ', steps: [], error: 'Остановлено' })
  await turn
  await closing
  assert.equal(acks[0]?.id, 'token')
  assert.equal(acks[0]?.error, undefined)
  const last = saved.findLast(x => x.chats[0].messages)
  assert.equal(last.chats[0].messages.at(-1).text, 'Частичный ответ')
})

test('failed writes remain dirty and close reports a persistent failure', async () => {
  const { dem, run, updates, saved } = await fixture()
  const write = dem.persist
  const acks = []
  dem.closeReady = reply => acks.push(reply)
  dem.persist = async () => { throw Error('disk full') }
  await assert.rejects(run('persist([current()])'), /disk full/)
  await updates({ prepareClose: 'a' })
  assert.equal(acks[0]?.error, 'disk full')
  dem.persist = write
  await updates({ prepareClose: 'b' })
  assert.equal(acks[1]?.id, 'b')
  assert.equal(saved.at(-1).chats[0].messages[0].text, 'chat A')
  assert.equal(saved.at(-1).chats[1].messages, undefined)
  await run('persist()')
  assert.equal(saved.at(-1).chats[0].messages, undefined)
})

test('Studio starts empty from the toolbar and a chat attachment opens only on explicit selection', async () => {
  const { get, run } = await fixture()
  run('window.demStudio={open:(items=[])=>{window.opened=items}}')
  run('window.demStudioAttach({id:"source",name:"Plan.pptx",kind:"pptx",count:3})')
  await get('#studio').onclick()
  assert.equal(run('window.opened.length'), 0)
  assert.equal(run('pending.length'), 1)
  await get('#files').children[0].children[0].onclick()
  assert.equal(run('window.opened[0].id'), 'source')
})

test('chat routes a PPTX attachment to a bounded studio operation without file contents in history', async () => {
  const { get, dem, sent, saved, run } = await fixture()
  const file = { id:'source',name:'Plan.pptx',kind:'pptx',count:3 }
  const ops = []
  dem.studio = async args => {
    ops.push(structuredClone(args))
    return { text:'Обновлено',item:{ ...file,id:'result' } }
  }
  run('window.demStudioAttach({id:"source",name:"Plan.pptx",kind:"pptx",count:3})')
  get('#prompt').value='Исправь заголовок'
  await get('#send').onclick()
  assert.equal(ops[0].action,'compose')
  assert.equal(ops[0].mode,'deck')
  assert.equal(ops[0].id,'source')
  assert.equal(ops[0].profile,'local')
  assert.equal(sent.length,0)
  assert.equal(saved.at(-1).chats[0].messages.at(-1).artifact.id,'result')
  assert.ok(!JSON.stringify(saved.at(-1)).includes('base64,'))
  get('#prompt').value='Привет'
  await get('#send').onclick()
  assert.deepEqual(sent[0].map(x=>x.content),['chat A','Привет'])
})
test('image and deck commands use the current selection and ignore retired Studio settings',async()=>{
  const { get, dem, sent, run }=await fixture()
  const ops=[]
  dem.studio=async args=>{ops.push(structuredClone(args));return {text:'Готово'}}
  run('state.studio={generate:{profile:"other",model:"special"}}')
  for(const prompt of ['/image Закат','Создай презентацию о Земле','/pptx Космос']){
    get('#prompt').value=prompt
    await get('#send').onclick()
  }
  assert.deepEqual(ops.map(x=>x.mode),['image','deck','deck'])
  assert.ok(ops.every(o=>o.action==='compose' && o.profile==='local' && !o.generate))
  assert.equal(run('state.server'),'local')
  assert.equal(sent.length,0)
})
test('drop adds bytes only to Studio and the correct action reaches it from chat', async () => {
  const {dem,handlers,get,saved,run}=await fixture()
  const calls=[]
  dem.studio=async data=>{
    calls.push(structuredClone(data))
    if (data.action==='import') return [{name:'Test.png',kind:'image',id:'opaque'}]
    return {text:'Готово'}
  }
  let prevented=false
  await handlers.drop({type:'drop',preventDefault(){prevented=true},dataTransfer:{files:[
    {name:'Test.png',size:3,arrayBuffer:async()=>new Uint8Array([34,55,66]).buffer},
  ]}})
  assert.equal(prevented,true)
  assert.deepEqual(Array.from(calls[0].files[0].data),[34,55,66])
  get('#prompt').value='Уменьши до 640 пикселей'
  await get('#send').onclick()
  assert.equal(calls[1].mode,'image')
  assert.equal(calls[1].id,'opaque')
  assert.doesNotMatch(JSON.stringify(saved.at(-1)),/arrayBuffer|"data"/)
  assert.equal(run("studioIntent('/pptx Нарисуй иллюстрации для слайдов',[]).mode"),'deck')
  assert.equal(run("studioIntent('/pptx Доклад по бюджету',[]).mode"),'deck')
})
test('a pending file import blocks sending and switching until it joins the correct draft', async () => {
  const {dem,handlers,get,saved,run}=await fixture()
  const gate=Promise.withResolvers(), calls=[]
  run('state.studio={vision:{profile:"other",model:"vision-specialist"}}')
  dem.studio=async args=>{
    if (args.action==='import') return [{name:'source.png',kind:'image',id:'source'}]
    calls.push(args)
    return {text:'read text'}
  }
  const importing=handlers.paste({type:'paste',preventDefault(){},clipboardData:{files:[
    {type:'image/png',name:'source.png',size:3,arrayBuffer:()=>gate.promise},
  ]}})
  get('#prompt').value='/vision Прочитай текст'
  await get('#send').onclick()
  assert.equal(calls.length,0)
  run('switchChat(state.chats[1])')
  assert.equal(run('state.current'),'A')
  run('clearTimeout(toastTimer)')
  gate.resolve(new Uint8Array([5,6,7]).buffer)
  await importing
  await get('#send').onclick()
  assert.deepEqual(Array.from(calls[0].ids),['source'])
  assert.equal(saved.at(-1).chats[0].messages.at(-1).model,'x')
})

test('web requests use only the current instruction and never leak into later model or project context', async () => {
  const { get, dem, saved, run } = await fixture()
  const calls = []
  dem.chat = async data => {
    calls.push(structuredClone(data))
    return { text:'Личный ответ по странице',steps:[],done:true }
  }
  dem.list=async()=>({items:[]})
  run('enabled=true; project="/demo"')
  get('#prompt').value='/web Нажми «Меню»'
  await get('#send').onclick()
  assert.deepEqual(calls[0].history,[{role:'user',content:'/web Нажми «Меню»'}])
  assert.ok(!calls[0].folder && !calls[0].system)
  assert.equal(saved.at(-1).chats[0].messages.at(-1).localOnly,true)
  get('#prompt').value='Привет'
  await get('#send').onclick()
  assert.deepEqual(calls[1].history.map(m=>m.content),['chat A','Привет'])
  assert.equal(calls[1].folder,'/demo')
})
test('simple web opening works before a model is configured',async()=>{
  const {run,get,sent}=await fixture()
  run('state.server=null;state.model=null')
  get('#prompt').value='Открой сайт https://example.org'
  await get('#send').onclick()
  assert.equal(sent.length,1)
  assert.equal(sent[0].length,1)
})
test('web results and private addresses are displayed but kept out of saved history',async()=>{
  const {get,run,dem,saved}=await fixture()
  dem.chat=async()=>({text:'SECRET-PAGE-CONTENT',steps:[],done:true})
  run('switchChat()')
  get('#prompt').value='/web https://example.org/account?token=SECRET-TOKEN проанализируй'
  await get('#send').onclick()
  assert.match(run('current().messages.at(-1).text'),/SECRET-PAGE-CONTENT/)
  assert.doesNotMatch(JSON.stringify(saved),/SECRET-PAGE-CONTENT|SECRET-TOKEN/)
})
test('auto search discloses Yandex and the selected model while typing without changing the existing hint', async () => {
  const {get,run}=await fixture()
  const existing=get('#hint').textContent
  get('#prompt').value='/search салон красоты'
  get('#prompt').oninput()
  assert.equal(get('#searchNotice').hidden,false)
  assert.match(get('#searchNotice').textContent,/Яндекс/)
  assert.match(get('#searchNotice').textContent,/Test/)
  assert.match(get('#searchNotice').textContent,/localhost:11434/)
  assert.match(get('#searchNotice').textContent,/без подтверждения/i)
  assert.equal(get('#hint').textContent,existing)
  run('state.model="other";update()')
  assert.match(get('#searchNotice').textContent,/other/)
  get('#prompt').value='Привет'
  get('#prompt').oninput()
  assert.equal(get('#searchNotice').hidden,true)
})
test('renderer has no manual browser connection surfaces', () => {
  const html=fs.readFileSync(path.resolve(__dirname,'..','index.html'),'utf8')
  const css=fs.readFileSync(path.resolve(__dirname,'..','style.css'),'utf8')
  assert.doesNotMatch(html,/id="web"|id="webPanel"|web-ui\.js|одноразовый код|расширение DEM/)
  assert.doesNotMatch(css,/#web(?:Panel|State|Install|Stop|Feedback|Folder|[., ])/)
})

test('free Alice sends search and web tasks to the browser chat path without coaching', async () => {
  for (const text of ['/search салон','/web Проанализируй страницу']) {
    const {get,run,dem}=await fixture()
    run("state.server=null;state.model=null;state.alice={mode:'free',helperId:'window'}")
    const calls=[]
    dem.coach=async()=>{assert.fail('web requests must not use coach')}
    dem.chat=async args=>{calls.push(args);return {text:'OK',steps:[],done:true}}
    get('#prompt').value=text
    await get('#send').onclick()
    assert.equal(calls.length,1)
    assert.equal(calls[0].id,'alice-free')
    assert.equal(calls[0].model,'alice-free')
    assert.equal(calls[0].webRequest,true)
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].history)),[{role:'user',content:text}])
  }
})

test('auto search rejects attachments and retains the draft without calling chat', async () => {
  const {get,sent,run,saved}=await fixture()
  run('pending=[{name:"private.txt",text:"SECRET"}]')
  get('#prompt').value='/search салон'
  await get('#send').onclick()
  assert.equal(sent.length,0)
  assert.equal(get('#prompt').value,'/search салон')
  assert.equal(run('pending.length'),1)
  assert.match(get('#toast').textContent,/вложени/)
  assert.ok(!JSON.stringify(saved).includes('SECRET'))
})
test('auto search uses one isolated turn and keeps its answer out of persisted and later context', async () => {
  const {get,dem,run,saved}=await fixture()
  const calls=[]
  dem.chat=async data=>{calls.push(structuredClone(data));return {text:'SEARCH-RESULT',steps:[],done:true}}
  get('#prompt').value='/search салон'
  await get('#send').onclick()
  assert.equal(calls[0].webRequest,true)
  assert.deepEqual(calls[0].history,[{role:'user',content:'/search салон'}])
  assert.ok(!calls[0].folder && !calls[0].system)
  assert.equal(run('current().messages.at(-1).text'),'SEARCH-RESULT')
  assert.ok(!JSON.stringify(saved).includes('SEARCH-RESULT'))
  get('#prompt').value='Привет'
  await get('#send').onclick()
  assert.deepEqual(calls[1].history.map(m=>m.content),['chat A','Привет'])
})
test('natural auto-search wording displays disclosure and rejects attached files before IPC', async () => {
  const {get,sent,run}=await fixture()
  for (const text of ['на открытой вкладки найди ближайший салн красоты','Найди в Яндексе салон красоты','/search салон красоты']) {
    get('#prompt').value=text
    get('#prompt').oninput()
    assert.equal(get('#searchNotice').hidden,false,text)
    assert.match(get('#searchNotice').textContent,/Яндекс/)
    run('pending=[{name:"private.txt",text:"SECRET"}]')
    await get('#send').onclick()
    assert.equal(sent.length,0,text)
    assert.equal(get('#prompt').value,text)
    run('pending=[]')
  }
})

test('only explicit automatic free settings enable the sidebar, never an old paid or manual helper', async () => {
  const {run,get,dem,sent}=await fixture()
  let calls=0
  dem.coach=async()=>{calls++;return {}}
  for (const previous of [{mode:'api',aliceId:'ya'}, {mode:'free',helperId:'manual'}, {mode:'free',helperId:'local'}, {mode:'free',helperId:'window',improve:false}]) {
    run('state.alice='+JSON.stringify(previous)+';update()')
    assert.equal(get('#aliceQuick').checked,false)
    get('#prompt').value='Исходный вопрос'
    await get('#send').onclick()
  }
  assert.equal(calls,0)
  assert.equal(sent.length,4)
})

test('the exact accepted Alice suggestion stays in local history, not in follow-up requests or export',async()=>{
  const {run,get,dem,saved}=await fixture()
  run("state.alice={mode:'free',helperId:'window',context:true,preview:true};state.memory='PRIVATE';update()")
  const calls=[]
  const suggestion='Объясни явление в двух предложениях.'
  let helper
  dem.coach=async args=>{helper=args;return {advice:suggestion}}
  dem.chat=async args=>{calls.push(args);return {steps:[],done:true,text:'OK',alicePrompt:args.advice}}
  get('#prompt').value='Почему бывает дождь?'
  await get('#send').onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(helper)),{mode:'window',direct:false,text:'Почему бывает дождь?',context:[]})
  assert.equal(calls[0].advice,suggestion)
  assert.equal(saved.at(-1).chats[0].messages.at(-1).alicePrompt,suggestion)
  assert.equal(run('serialize(current().messages.at(-1)).content'),'OK')
  assert.equal(get('#messages').children.at(-1).querySelector('.alice-prompt-slot').children.length,1)
  get('#aliceQuick').checked=false
  await get('#aliceQuick').onchange()
  get('#prompt').value='А почему зимой?'
  await get('#send').onclick()
  assert.ok(!JSON.stringify(calls[1]).includes(suggestion))
})

test('unavailable free Alice silently falls back to one unchanged main-model request',async()=>{
  for (const result of [null, {}, {skip:true}, {failed:true}, {advice:''}]) {
    const {run,get,dem}=await fixture()
    run("state.alice={mode:'free',helperId:'window'};update()")
    const calls=[]
    dem.coach=async()=>{if (!result) throw Error('offline');return result}
    dem.chat=async args=>{calls.push(args);return {steps:[],done:true,text:'OK'}}
    get('#prompt').value='Исходная формулировка'
    await get('#send').onclick()
    assert.equal(calls.length,1)
    assert.equal(calls[0].history.at(-1).content,'Исходная формулировка')
    assert.equal(calls[0].advice,undefined)
    assert.equal(calls[0].id,'local')
    assert.equal(run('current().messages.at(-1).error'),undefined)
    assert.equal(run('current().messages.at(-1).alicePrompt'),undefined)
    assert.equal(get('#aliceQuick').checked,true)
    assert.equal(get('#prompt').value,'')
  }
})

test('a failed primary request before delivery does not expose a draft suggestion as sent',async()=>{
  const {run,get,dem}=await fixture()
  run("state.alice={mode:'free',helperId:'window'};update()")
  dem.coach=async()=>({advice:'Не доставлено'})
  dem.chat=async()=>{throw Error('offline')}
  get('#prompt').value='Вопрос'
  await get('#send').onclick()
  assert.equal(run('current().messages.at(-1).alicePrompt'),undefined)
  assert.equal(run('current().messages.at(-1).error'),'offline')
})

test('cancelling a pending coach cannot start the primary on a late response',async()=>{
  const {run,get,dem,sent}=await fixture()
  run("state.alice={mode:'free',helperId:'window'}")
  const late=Promise.withResolvers()
  dem.coach=()=>late.promise
  dem.stop=async()=>{}
  get('#prompt').value='Нужна подсказка'
  const send=get('#send').onclick()
  await new Promise(resolve=>setImmediate(resolve))
  await get('#send').onclick()
  late.resolve({advice:'Поздняя подсказка'})
  await send
  assert.equal(sent.length,0)
  assert.equal(run('busy'),false)
})
test('Stop while Alice is unavailable never triggers a fallback request',async()=>{
  const {run,get,dem,sent}=await fixture()
  run("state.alice={mode:'free',helperId:'window'}")
  const late=Promise.withResolvers()
  dem.coach=()=>late.promise
  dem.stop=async()=>{}
  get('#prompt').value='Вопрос'
  const turn=get('#send').onclick()
  await new Promise(resolve=>setImmediate(resolve))
  await get('#send').onclick()
  late.reject(Error('offline'))
  await turn
  assert.equal(sent.length,0)
  assert.equal(get('#prompt').value,'Вопрос')
  assert.equal(run('current().messages.at(-1).error'),'Остановлено')
})

test('configured free mode uses the window directly without the main model', async () => {
  const {run,get,dem,sent}=await fixture()
  run("state.alice={mode:'free',helperId:'window'}; state.server=null; state.model=null; update()")
  const calls=[]
  dem.coach=async args=>{calls.push(args);return {reply:'Ответ Алисы'}}
  get('#prompt').value='Первый вопрос'
  run('searchNotice()')
  assert.match(get('#aliceNotice').textContent,/https:\/\/alice\.yandex\.ru\//)
  assert.match(get('#model span').textContent,/бесплатно/)
  await get('#send').onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[{mode:'window',direct:true,text:'Первый вопрос',context:[]}])
  assert.equal(sent.length,0)
  assert.equal(run('current().messages.at(-1).text'),'Ответ Алисы')
  assert.ok(run('current().messages.slice(-2).every(m=>m.localOnly && m.aliceWindow)'))
  run("state.server='local';state.model='x';state.alice.mode='off'")
  get('#prompt').value='Вопрос основной модели'
  await get('#send').onclick()
  assert.doesNotMatch(JSON.stringify(sent),/Первый вопрос|Ответ Алисы/)
})

test('when Alice is the only model an outage keeps the draft and never chooses a paid profile', async () => {
  const {run,get,dem,sent}=await fixture()
  run("state.alice={mode:'free',helperId:'window'};state.server=null;state.model=null")
  dem.coach=async()=>{throw Error('Алиса недоступна')}
  get('#prompt').value='Исходный вопрос'
  await get('#send').onclick()
  assert.equal(get('#prompt').value,'Исходный вопрос')
  assert.equal(sent.length,0)
  assert.match(run('current().messages.at(-1).error'),/Алиса недоступна/)
  assert.ok(run('current().messages.slice(-2).every(m=>m.localOnly)'))
})

test('window recipient is visible for direct search text and skipped advice preserves the main request', async () => {
  const {run,get,dem}=await fixture()
  run("state.alice={mode:'free',helperId:'window'};state.server=null;state.model=null")
  get('#prompt').value='/search прогноз погоды в Москве'
  run('searchNotice()')
  assert.equal(get('#aliceNotice').hidden,true)
  assert.equal(get('#searchNotice').hidden,false)
  assert.match(get('#searchNotice').textContent,/https:\/\/alice\.yandex\.ru\//)
  run("state.server='local';state.model='x'")
  let primary
  dem.coach=async()=>({skip:true})
  dem.chat=async args=>{primary=args;return {steps:[],done:true,text:'OK'}}
  get('#prompt').value='Исходная формулировка'
  await get('#send').onclick()
  assert.equal(primary.advice,undefined)
  assert.equal(primary.history.at(-1).content,'Исходная формулировка')
})


test('model picker can switch from Ollama to direct window and back without removing a profile', async () => {
  const {run,get,dem,saved}=await fixture()
  run("state.alice={mode:'free',helperId:'window'};enabled=true;project='/demo';verified='local'")
  dem.remove=async()=>{throw Error('Profile removal must not be used')}
  get('#model').onclick()
  assert.match(get('#modelResults').innerHTML,/Алиса AI · бесплатно/)
  assert.match(get('#modelResults').innerHTML,/https:\/\/alice\.yandex\.ru\//)
  await get('modelRow0').onclick()
  assert.equal(run('state.server'),null)
  assert.equal(run('state.model'),null)
  assert.equal(run('enabled'),false)
  assert.equal(run('verified'),'')
  assert.equal(run('project'),'/demo')
  assert.equal(run('profiles.length'),1)
  assert.equal(saved.at(-1).server,null)
  get('#model').onclick()
  assert.match(get('#modelResults').innerHTML,/class="entry selected"[^]*?Алиса AI · бесплатно/)
  await get('modelRow1').onclick()
  assert.equal(run('state.server'),'local')
  assert.equal(run('state.model'),'x')
  assert.equal(run('profiles.length'),1)
  assert.equal(run('enabled'),false)
  assert.equal(saved.at(-1).server,'local')
})

test('Alice is always selectable, legacy settings do not enable request improvement', async () => {
  const {run,get,dem,sent}=await fixture()
  run("state.alice={mode:'free'}")
  get('#model').onclick()
  assert.match(get('#modelResults').innerHTML,/Алиса AI · бесплатно/)
  let helper
  dem.coach=async args=>{helper=args;return {skip:true}}
  run('dialog.close()')
  get('#prompt').value='Вопрос старого пользователя'
  await get('#send').onclick()
  assert.equal(helper,undefined)
  assert.equal(sent.length,1)
  run("state.alice.helperId='window';profiles=[];state.server=null;state.model=null")
  get('#model').onclick()
  assert.match(get('#modelResults').innerHTML,/Алиса AI · бесплатно/)
  await get('modelRow0').onclick()
  assert.equal(run('state.server'),null)
})

test('sidebar checkbox enables free Alice in DEM and disables it for the next turn',async()=>{
  const {run,get,dem,saved}=await fixture()
  const html=fs.readFileSync(path.resolve(__dirname,'../index.html'),'utf8')
  assert.match(html,/<aside[^>]*>[^]*?<input[^>]*id="aliceQuick"[^>]*type="checkbox"[^>]*>[^]*?Улучшить мои запросы с помощью Алисы AI[^]*?<\/aside>/)
  const box=get('#aliceQuick')
  assert.equal(box.checked,false)
  const calls=[]
  dem.coach=async args=>{calls.push(args);return {advice:'Ответь просто.'}}
  dem.chat=async args=>{calls.push(args);return {steps:[],done:true,text:'OK'}}
  get('#prompt').value='Мой вопрос'
  box.checked=true
  await box.onchange()
  assert.equal(get('#prompt').value,'Мой вопрос')
  assert.equal(calls.length,0)
  assert.equal(saved.at(-1).alice.helperId,'window')
  assert.equal(saved.at(-1).alice.mode,'free')
  assert.equal(saved.at(-1).alice.improve,true)
  assert.equal(get('#aliceNotice').hidden,false)
  assert.doesNotMatch(get('#aliceNotice').textContent,/расширени|браузер/i)
  await get('#send').onclick()
  assert.equal(calls[0].mode,'window')
  assert.equal(calls[0].direct,false)
  assert.equal(calls[1].advice,'Ответь просто.')
  assert.equal(calls[1].id,'local')
  box.checked=false
  await box.onchange()
  assert.equal(saved.at(-1).alice.mode,'off')
  assert.equal(get('#aliceNotice').hidden,true)
  get('#prompt').value='Без помощника'
  await get('#send').onclick()
  assert.equal(calls.length,3)
  assert.equal(calls[2].id,'local')
  assert.equal(calls[2].advice,undefined)
})
test('sidebar checkbox works without a profile and never requests external or paid access',async()=>{
  const {run,get,dem,sent}=await fixture()
  run('profiles=[];state.server=null;state.model=null;update()')
  const box=get('#aliceQuick')
  dem.coach=async a=>{
    assert.equal(a.direct,true)
    assert.equal(a.mode,'window')
    assert.deepEqual(Array.from(a.context),[])
    return {reply:'42'}
  }
  box.checked=true
  await box.onchange()
  get('#prompt').value='Сколько будет шесть на семь?'
  await get('#send').onclick()
  assert.equal(run('current().messages.at(-1).text'),'42')
  assert.equal(sent.length,0)
  box.checked=false
  await box.onchange()
  assert.equal(run('coachRoute(effectiveServer(),alicePrefs()).direct'),true)
  assert.equal(get('#model span').textContent,'Алиса AI · бесплатно')
})
test('the checkbox has no settings and never changes the independently selected Alice Pro',async()=>{
  const {run,get,saved,dem}=await fixture()
  const html=fs.readFileSync(path.resolve(__dirname,'../index.html'),'utf8')
  assert.doesNotMatch(html,/aliceQuickSettings|Настройки Алисы AI/)
  run("profiles.push({id:'ya',preset:'alice',type:'openai',name:'Алиса AI Pro',url:'https://ai.api.cloud.yandex.net/v1',model:'gpt://abc/ali',models:['gpt://abc/ali'],hasKey:true});state.alice={mode:'api',aliceId:'ya',preview:true,context:true};state.server='ya';state.model='gpt://abc/ali'; update()")
  const box=get('#aliceQuick')
  assert.equal(box.checked,false)
  let calls=0
  dem.coach=async args=>{calls++;assert.equal(args.mode,'window');return {advice:'Объясни кратко.'}}
  const sent=[]
  dem.chat=async args=>{sent.push(args);return {steps:[],done:true,text:'OK'}}
  for(const on of [true,false]){
    box.checked=on
    await box.onchange()
    assert.equal(saved.at(-1).server,'ya')
    assert.equal(run('effectiveServer().id'),'ya')
    assert.equal(run('effectiveModel(effectiveServer())'),'gpt://abc/ali')
    assert.equal(saved.at(-1).alice.preview,undefined)
    get('#prompt').value='Вопрос'
    await get('#send').onclick()
    assert.equal(sent.at(-1).id,'ya')
  }
  assert.equal(calls,1)
  assert.equal(sent[0].advice,'Объясни кратко.')
  assert.equal(sent[1].advice,undefined)
})
test('former automatic Alice profiles use the free background chat with no extra context',async()=>{
  const {run,get}=await fixture()
  run("state.alice={mode:'free',helperId:'extension',context:true};update()")
  assert.equal(get('#aliceQuick').checked,true)
  assert.equal(run("coachRoute(effectiveServer(),alicePrefs()).mode"),'window')
  run('busy=true;update()')
  assert.equal(get('#aliceQuick').disabled,true)
})

test('failure to save the checkbox does not silently enable external requests',async()=>{
  const {run,get,dem}=await fixture()
  dem.persist=async()=>{throw Error('Диск недоступен')}
  const box=get('#aliceQuick')
  box.checked=true
  await box.onchange()
  assert.equal(box.checked,false)
  assert.equal(run('alicePrefs().mode'),'off')
  assert.match(get('#toast').textContent,/Диск недоступен/)
  run('clearTimeout(toastTimer)')
})

test('changing the model is locked until the Alice setting is saved or rolled back',async()=>{
  const {run,get,dem}=await fixture()
  const gate=Promise.withResolvers()
  dem.persist=()=>gate.promise
  const box=get('#aliceQuick')
  box.checked=true
  const saving=box.onchange()
  get('#model').onclick()
  const openedDuringSave=run('!!dialog.open')
  gate.reject(Error('Диск недоступен'))
  await saving
  run('clearTimeout(toastTimer)')
  assert.equal(openedDuringSave,false)
  assert.equal(box.checked,false)
  assert.equal(box.disabled,false)
  get('#model').onclick()
  assert.equal(run('dialog.open'),true)
})
test('the Alice switch becomes available after a terminal command or a file import',async()=>{
  const {run,get}=await fixture()
  const box=get('#aliceQuick')
  run("terminalEvent({kind:'start',command:'echo test',cwd:'/tmp'});update()")
  assert.equal(box.disabled,true)
  run("terminalEvent({kind:'end',summary:'OK',code:0})")
  assert.equal(box.disabled,false)
  await run("attachFiles(async()=>{update();return []})")
  assert.equal(box.disabled,false)
})

function observePromptElements(run) {
  // Add the browser's element names and initial <details> state to the shared DOM double.
  run(`document.createElement = ((create) => tag => {
    const node = create(tag)
    node.localName = tag
    if (tag === 'details') node.open = false
    return node
  })(document.createElement)`)
}

test('Alice prompt from saved history is plain text in a collapsed disclosure', async () => {
  const { get, run, parsed } = await fixture()
  observePromptElements(run)
  const prompt = '**Точно** <img src=x onerror=alert(1)>\nВторая строка'
  run(`current().messages.push({role:'assistant',text:'Ответ',steps:[],alicePrompt:${JSON.stringify(prompt)}})
    current().messages.push({role:'assistant',text:'Без подсказки',steps:[]})`)
  const before = parsed()
  run('render()')
  const [, withPrompt, withoutPrompt] = get('#messages').children
  assert.match(withPrompt.innerHTML, /class="alice-prompt-slot"/)
  const disclosure = withPrompt.querySelector('.alice-prompt-slot').children[0]
  assert.ok(disclosure, 'saved Alice prompt is visible as a disclosure')
  assert.equal(disclosure.localName, 'details')
  assert.equal(disclosure.open, false)
  assert.equal(disclosure.children[0].localName, 'summary')
  assert.equal(disclosure.children[0].textContent, 'Промпт Алисы')
  assert.equal(disclosure.children[1].textContent, prompt)
  assert.equal(disclosure.children[1].innerHTML, undefined)
  assert.equal(withoutPrompt.querySelector('.alice-prompt-slot').children.length, 0)
  assert.equal(parsed() - before, 2, 'only assistant answers pass through Markdown')
  disclosure.open = true
  run('render()')
  const restored = get('#messages').children[1].querySelector('.alice-prompt-slot').children[0]
  assert.equal(restored.open, false, 'opening history again starts with a collapsed disclosure')
  assert.equal(restored.children[1].textContent, prompt)
})

test('Alice prompt appears during repaint without resetting an expanded disclosure', async () => {
  const { get, run } = await fixture()
  observePromptElements(run)
  run(`{
    const m = {role:'assistant',text:'',steps:[]}
    stream = {m,el:message(m),rendered:0,status:'Жду ответ'}
  }`)
  const slot = get('#messages').children.at(-1).querySelector('.alice-prompt-slot')
  assert.equal(slot.children.length, 0)
  run("stream.m.alicePrompt = 'Точная подсказка'; repaint()")
  const disclosure = slot.children[0]
  assert.ok(disclosure, 'submitted Alice prompt is shown before the answer is finished')
  assert.equal(disclosure.open, false)
  disclosure.open = true
  run("stream.m.text = 'Ответ'; repaint(); repaint(true)")
  assert.equal(slot.children.length, 1)
  assert.equal(slot.children[0], disclosure)
  assert.equal(disclosure.open, true)
  assert.equal(disclosure.children[1].textContent, 'Точная подсказка')
})

test('free Alice is the default even when the helper is off and hands a search proposal to Studio only',async()=>{
  const {run,get,dem,sent,saved}=await fixture()
  run('profiles=[];state.server=null;state.model=null;state.alice={mode:"off"};update();window.demStudio={open:(files,data)=>{window.proposal=data}}')
  assert.equal(get('#model span').textContent,'Алиса AI · бесплатно')
  assert.equal(get('#aliceQuick').checked,false)
  let request
  dem.studio=async args=>{
    request=args
    return {text:'Поищем фото?',offer:{token:'one-use-token',queries:['Mount Etna']}}
  }
  get('#prompt').value='/pptx Два слайда о вулкане'
  await get('#send').onclick()
  assert.equal(request.action,'compose')
  assert.equal(request.profile,'alice-free')
  assert.equal(run('window.proposal.response.offer.queries[0]'),'Mount Etna')
  assert.equal(run('window.proposal.mode'),'deck')
  assert.doesNotMatch(JSON.stringify(saved.at(-1)),/one-use-token|Mount Etna/)
  assert.equal(sent.length,0)
})

test('welcome offers studio modes without connection promotions in either profile state', async () => {
  const { get, run, sent } = await fixture()
  const source = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8')
  const welcome = source.slice(source.indexOf('<div id="welcome"'), source.indexOf('<div id="messages"'))
  assert.match(welcome, /Создать или редактировать презентацию/)
  assert.match(welcome, /Создать или найти фото или картинку/)
  assert.doesNotMatch(welcome, /Подключить|Ollama|Облачные модели|ключ/)
  assert.match(welcome, /title="Поиск в Яндексе"/)
  get('#new').onclick()
  for (const connected of [true, false]) {
    if (!connected) run('state.server = undefined; render()')
    assert.equal(get('#welcome').hidden, false)
    run('window.demStudio={open:(items, options)=>{window.welcomeOpened={items,mode:options.mode}}}')
    for (const mode of ['deck', 'image']) {
      get('#welcome-' + mode).onclick()
      assert.equal(run('window.welcomeOpened.mode'), mode)
      assert.equal(run('window.welcomeOpened.items.length'), 0)
    }
  }
  assert.equal(sent.length, 0)
})

test('welcome capability shortcuts prepare real actions without submitting a prompt', async () => {
  const { get, run, sent, dem } = await fixture()
  let picks = 0
  dem.pick = async () => { picks++; return [] }
  await get('#welcome-files').onclick()
  assert.equal(picks, 1)
  get('#project').hidden = true
  get('#welcome-project').onclick()
  assert.equal(get('#project').hidden, false)
  get('#prompt').value = 'погода'
  get('#welcome-search').onclick()
  get('#welcome-search').onclick()
  assert.equal(get('#prompt').value, '/search погода')
  get('#welcome-terminal').onclick()
  assert.equal(get('#terminal').hidden, false)
  get('#prompt').value = 'черновик'
  get('#welcome-code').onclick()
  assert.equal(get('#prompt').value, 'Помоги реализовать черновик')
  get('#prompt').value = 'абзац'
  get('#welcome-text').onclick()
  get('#welcome-text').onclick()
  assert.equal(get('#prompt').value, 'Отредактируй текст:\nабзац')
  assert.equal(sent.length, 0)
})


test('free Alice search discloses Yandex and Alice before sending with helper on or off', async () => {
  for (const mode of ['free','off']) {
    const {get,run,sent}=await fixture()
    run(`state.server=null;state.model=null;state.alice={mode:'${mode}',helperId:'window'}`)
    get('#prompt').value='/search прогноз погоды'
    get('#prompt').oninput()
    assert.equal(get('#searchNotice').hidden,false)
    assert.match(get('#searchNotice').textContent,/Яндекс получит запрос/)
    assert.match(get('#searchNotice').textContent,/бесплатн.*Алис/)
    assert.match(get('#searchNotice').textContent,/https:\/\/alice\.yandex\.ru\//)
    assert.match(get('#searchNotice').textContent,/запрос и выдачу/)
    assert.equal(get('#aliceNotice').hidden,true)
    assert.equal(sent.length,0)
  }
})

test('recoloring a photo opens a private Studio preview and never routes the photo to vision',async()=>{
  const { get,dem,run,saved }=await fixture()
  run('window.demStudio={open:(files,data)=>{window.proposal=data}}')
  const steps=[]
  dem.studio=async args=>{
    steps.push(structuredClone(args))
    return {text:'Проверьте цвет',recolor:{token:'hidden-draft',dataUrl:'data:image/png;base64,privatePixels'}}
  }
  run('window.demStudioAttach({id:"input",name:"Кадр.png",kind:"image"})')
  get('#prompt').value='Перекрась стол в зелёный'
  await get('#send').onclick()
  assert.equal(steps[0].action,'compose')
  assert.equal(steps[0].mode,'image')
  assert.equal(run('window.proposal.response.recolor.token'),'hidden-draft')
  assert.doesNotMatch(JSON.stringify(saved),/privatePixels|hidden-draft/)
})

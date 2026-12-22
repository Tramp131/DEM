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
  assert.equal(ops[0].action,'chat')
  assert.equal(ops[0].mode,'deck')
  assert.deepEqual(ops[0].ids,['source'])
  assert.equal(ops[0].profile,'local')
  assert.equal(sent.length,0)
  assert.equal(saved.at(-1).chats[0].messages.at(-1).artifact.id,'result')
  assert.ok(!JSON.stringify(saved.at(-1)).includes('base64,'))
  get('#prompt').value='Привет'
  await get('#send').onclick()
  assert.deepEqual(sent[0].map(x=>x.content),['chat A','Привет'])
})
test('image and deck commands select a specialist without switching the primary model',async()=>{
  const { get, dem, sent, run }=await fixture()
  const ops=[]
  dem.studio=async args=>{ops.push(structuredClone(args));return {text:'Готово'}}
  run('state.studio={generate:{profile:"other",model:"special"}}')
  for(const prompt of ['/image Закат','Создай презентацию о Земле','/pptx Космос']){
    get('#prompt').value=prompt
    await get('#send').onclick()
  }
  assert.deepEqual(ops.map(x=>x.mode),['image','deck','deck'])
  assert.deepEqual(ops[0].generate,{profile:'other',model:'special'})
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
  assert.equal(calls[1].mode,'transform')
  assert.deepEqual(calls[1].ids,['opaque'])
  assert.doesNotMatch(JSON.stringify(saved.at(-1)),/arrayBuffer|"data"/)
  assert.equal(run("studioIntent('/pptx Нарисуй иллюстрации для слайдов',[]).illustrate"),true)
  assert.ok(!run("studioIntent('/pptx Доклад по бюджету',[]).illustrate"))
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
  assert.equal(saved.at(-1).chats[0].messages.at(-1).model,'vision-specialist')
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
test('a pasted browser pairing code is never queued for the chat or saved', async()=>{
  const { get, sent, saved } = await fixture()
  const code='54321.'+'a'.repeat(43)
  get('#prompt').value='Мой код '+code
  await get('#send').onclick()
  assert.equal(sent.length,0)
  assert.ok(!JSON.stringify(saved).includes(code))
  assert.match(get('#toast').textContent,/расширени/)
})

'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStudio } = require('../studio')
const photo = fs.readFileSync(path.resolve(__dirname, '../icon.png'))
const primary = { profile:'text', model:'small' }
function setup(t, overrides={}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-studio-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const sent = [], approvals = [], plans = [], renders = []
  const controller = createStudio({
    dir, accounts: {
      visible: () => [{ id:'text', name:'Local', url:'http://localhost:11434', type:'ollama', models:['small'] },
        { id:'other', name:'Other', url:'https://mock.invalid/v1', type:'openai', models:['vision'] }],
      active: async id => id === 'text' ? {id, url:'http://localhost:11434', type:'ollama'} :
        {id, name:'Other',url:'https://mock.invalid/v1',type:'openai',key:'private-key'},
    },
    consent: async detail => { approvals.push(detail); return true },
    askModel: async (p,messages,signal) => { sent.push({p,messages,signal}); return { content:plans.shift() } },
    render: async (_,input) => { renders.push(input); return input.dataUrl },
    ...overrides,
  })
  const put = () => controller.request({action:'import',files:[{name:'photo.png', data:photo}]})
  return { dir, put, sent, approvals, plans, renders, request:controller.request, controller }
}
test('local versions work offline and return only explicit previews, never paths', async t => {
  const { put, request, sent, approvals, renders } = setup(t)
  const [a] = await put()
  const b = await request({action:'transform',id:a.id,options:{flip:'vertical'}})
  assert.equal(b.kind,'image')
  assert.equal(b.parentId,a.id)
  assert.equal(renders[0].flip,'vertical')
  assert.deepEqual(sent,[])
  assert.deepEqual(approvals,[])
  const list = await request({action:'list'})
  assert.equal(list.length,2)
  assert.doesNotMatch(JSON.stringify(list),/base64|dataUrl|content|path/)
  assert.equal((await request({action:'preview',id:b.id})).dataUrl,'data:image/png;base64,'+photo.toString('base64'))
  await assert.rejects(request({action:'preview',id:'../../servers.json'}))
  await assert.rejects(request({action:'import',files:[{name:'secret.jpg',data:photo}]}))
})
test('text-only planner sees image geometry and no bytes or storage path', async t => {
  const { put, plans, sent, request, dir } = setup(t)
  const [a]=await put()
  plans.push('~~~json\n{"options":{"rotate":180}}\n~~~')
  const b=await request({action:'plan',id:a.id,...primary,prompt:'Поверни на 180°'})
  assert.equal(b.kind,'image')
  const text=JSON.stringify(sent[0].messages)
  assert.match(text,/256/)
  assert.ok(!text.includes(dir) && !text.includes('iVBOR'))
  assert.equal(sent[0].p.model,'small')
})
test('untrusted model output cannot choose a path, run code or import other files', async t => {
  const {put,request,plans}=setup(t)
  const [a]=await put()
  for (const bad of ['{"command":"echo 1"}','{"options":{"width":42},"target":"x"}','text {"options":{"rotate":180}}']) {
    plans.push(bad)
    await assert.rejects(request({action:'plan',id:a.id,...primary,prompt:'измени размер'}))
  }
  assert.equal((await request({action:'list'})).length,1)
  await assert.rejects(request({action:'create',slides:[{title:'X',image:'../../private.png'}]}))
  await assert.rejects(request({action:'execute',command:'guess'}))
})
test('declining transfer stops before fetching credentials or invoking providers', async t => {
  let touched=0
  const {put,request,approvals,sent}=setup(t,{
    accounts:{visible:()=>[{id:'text',type:'ollama',url:'http://localhost:11434',name:'Local'}],active:async()=>{touched++}},
    consent:async info=>{ approvals.push(info);return false },
  })
  const [a]=await put()
  for (const action of ['vision','plan'])
    await assert.rejects(request({action,id:a.id,...primary,prompt:'test'}),/отмен|отклон/i)
  assert.equal(touched,0)
  assert.equal(sent.length,0)
  assert.equal(approvals.length,2)
  assert.match(JSON.stringify(approvals),/photo.png/)
})
test('chat can use a separate vision profile without giving pixels to the primary model', async t => {
  const {put,request,approvals,sent}=setup(t)
  let body
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://mock.invalid/v1/chat/completions')
    assert.equal(options.headers.Authorization, 'Bearer private-key')
    body=JSON.parse(options.body)
    return Response.json({choices:[{message:{content:'На снимке логотип.'}}]})
  })
  const [a]=await put()
  const result=await request({action:'chat',ids:[a.id],...primary,vision:{profile:'other',model:'vision'},mode:'vision',prompt:'Что на снимке?'})
  assert.match(result.text,/логотип/)
  assert.equal(sent.length,0)
  assert.equal(body.model,'vision')
  assert.equal(body.messages[0].content[1].type,'image_url')
  assert.doesNotMatch(JSON.stringify(approvals),/private-key/)
})
test('create, inspect, edit and export a real local PPTX using a text-only model', async t=>{
  const {put,request,plans,sent,dir}=setup(t,{selectSave:async ()=>path.join(dir,'saved.pptx')})
  const [photoItem]=await put()
  plans.push(JSON.stringify({slides:[{title:'План',body:'Данные',image:'image1'},{title:'Итоги'}]}))
  const result=await request({action:'chat',mode:'deck',ids:[photoItem.id],...primary,prompt:'Составь презентацию'})
  const deck=result.item
  assert.equal(deck.count,2)
  assert.doesNotMatch(JSON.stringify(sent[0].messages),/iVBOR|base64,/)
  const preview=await request({action:'preview',id:deck.id,slide:0})
  assert.equal(preview.slide.title,'План')
  assert.ok(preview.slide.elements.some(e=>e.type==='image'))
  plans.push(JSON.stringify({operations:[{op:'replace',slide:0,index:0,text:'Готово'}]}))
  const edited=await request({action:'plan',id:deck.id,...primary,prompt:'Поменяй заголовок'})
  assert.equal(edited.parentId,deck.id)
  assert.match(JSON.stringify(sent[1].messages),/Данные/)
  assert.doesNotMatch(JSON.stringify(sent[1].messages),/iVBOR|base64,/)
  assert.equal((await request({action:'preview',id:deck.id})).slide.title,'План')
  assert.equal((await request({action:'preview',id:edited.id})).slide.title,'Готово')
  assert.equal(await request({action:'save',id:edited.id}),true)
  assert.equal(fs.readFileSync(path.join(dir,'saved.pptx')).subarray(0,2).toString(),'PK')
})
test('cancel aborts a planner and late replies cannot produce drafts', async t=>{
  const started=Promise.withResolvers(), replied=Promise.withResolvers()
  const {request}=setup(t,{askModel:async()=>{started.resolve();return replied.promise}})
  const turn=request({action:'plan',...primary,prompt:'make it'})
  await started.promise
  assert.equal(await request({action:'cancel'}),true)
  replied.resolve({content:'{"slides":[{"title":"cancelled"}]}'})
  await assert.rejects(turn,/останов|отмен/i)
  assert.deepEqual(await request({action:'list'}),[])
})
test('a deck may use a separately approved image generator only when enabled', async t => {
  const {request,plans,approvals,sent}=setup(t)
  const plan=JSON.stringify({slides:[{title:'Парк',imagePrompt:'Деревья у озера'}]})
  let calls=0
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls++
    assert.equal(url,'https://mock.invalid/v1/images/generations')
    assert.deepEqual(JSON.parse(options.body),{model:'gpt-image-test',prompt:'Деревья у озера',n:1})
    return Response.json({data:[{b64_json:photo.toString('base64')}]})
  })
  const args={action:'chat',mode:'deck',ids:[],...primary,generate:{profile:'other',model:'gpt-image-test'},prompt:'Создай презентацию о парке с иллюстрациями'}
  plans.push(plan,plan,JSON.stringify({slides:Array(5).fill({title:'T',imagePrompt:'Пейзаж'})}))
  await assert.rejects(request(args),/иллюстрац/i)
  assert.equal(calls,0)
  const result=await request({...args,illustrate:true})
  const preview=await request({action:'preview',id:result.item.id})
  assert.equal(preview.slide.elements.find(x=>x.type==='image').dataUrl,'data:image/png;base64,'+photo.toString('base64'))
  assert.match(sent[1].messages[0].content,/imagePrompt/)
  assert.equal(approvals.at(-1).prompt,'Деревья у озера')
  assert.equal(approvals.at(-1).model,'gpt-image-test')
  await assert.rejects(request({...args,illustrate:true}),/4/)
  assert.equal(calls,1)
})
test('a ChatGPT sign-in can refresh once on expired planning and vision requests without a new recipient', async t => {
  const account={id:'g',type:'responses',auth:'chatgpt',url:'https://api.openai.com/v1',models:['x']}
  const force=[],credentials=[]
  const {request,put,approvals}=setup(t,{
    accounts:{visible:()=>[account],active:async(_,refresh=false)=>{
      force.push(refresh)
      return {...account,key:refresh?'current':'old'}
    }},
    askModel:async p=>{
      if (p.key==='old') throw Object.assign(Error('authentication_error'),{expired:true})
      return {content:'{"slides":[{"title":"Test"}]}'}
    },
  })
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    credentials.push(options.headers.Authorization)
    if (credentials.length===1) return new Response('denied',{status:401})
    return Response.json({output:[{type:'message',content:[{type:'output_text',text:'Заголовок'}]}]})
  })
  const common={profile:'g',model:'x',prompt:'Тест'}
  const [img]=await put()
  const file=await request({action:'plan',...common})
  assert.equal(file.count,1)
  assert.equal(await request({action:'vision',id:img.id,...common}),'Заголовок')
  assert.deepEqual(credentials,['Bearer old','Bearer current'])
  assert.deepEqual(force,[false,true,false,true])
  assert.equal(approvals.length,2)
})
test('renewal does not allow switching to another endpoint after approval', async t => {
  const account={id:'g',type:'responses',auth:'chatgpt',url:'https://api.openai.com/v1',models:['x']}
  let calls=0
  const {request}=setup(t,{
    accounts:{visible:()=>[account],active:async(_,refresh)=>refresh ? {...account,url:'https://other.invalid'} : account},
    askModel:async()=>{calls++; throw Object.assign(Error('authentication_error'),{expired:true})},
  })
  await assert.rejects(request({action:'plan',profile:'g',model:'x',prompt:'Тест'}),/изменилось/)
  assert.equal(calls,1)
})
test('out-of-scope library images cannot be selected by a presentation plan', async t => {
  const {request,put,plans}=setup(t)
  const [privateItem]=await put()
  const [userSelected]=await put()
  plans.push(JSON.stringify({slides:[{title:'План',image:privateItem.id}]}))
  await assert.rejects(request({action:'plan',images:[userSelected.id],...primary,prompt:'Один слайд'}),/недоступное/)
  assert.equal((await request({action:'list'})).length,2)
})
test('unselected image bytes are not needed just to plan a deck',async t=>{
  const {request,put,plans,dir}=setup(t)
  const [photoItem]=await put()
  const stored=path.join(dir,'studio',photoItem.id,'content')
  fs.writeFileSync(stored,'damaged')
  plans.push(JSON.stringify({slides:[{title:'Только текст'}]}),JSON.stringify({slides:[{title:'Фото',image:'image1'}]}))
  const args={action:'chat',ids:[photoItem.id],mode:'deck',...primary,prompt:'Материалы для презентации'}
  assert.equal((await request(args)).item.count,1)
  await assert.rejects(request(args),/изменил/)
})

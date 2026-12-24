'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStudio } = require('../studio')
const photo = fs.readFileSync(path.resolve(__dirname, '../icon.png'))
const dataUrl = 'data:image/png;base64,' + photo.toString('base64')
const prompt = 'Измени цвет стола на фото на зеленый'
const valid = JSON.stringify({object:'стол',color:'#32934a',anchor:'bottom'})
const broken = JSON.stringify({options:{rotate:0,flip:'horizontal'}})
const selections = [{}, {profile:'local',model:'qwen'}]

function fixture(t, response = valid, allow = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dem-paint-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const calls = [], approvals = [], renders = [], searches = []
  const profiles = [{id:'local',type:'ollama',url:'http://localhost:11434',models:['qwen']}]
  const searchImages = async (...args) => { searches.push(args); throw Error('Unexpected image search') }
  const {request} = createStudio({dir,
    accounts:{visible:()=>profiles,active:async id=>profiles.find(p=>p.id===id)},
    consent:async info=>{ approvals.push(info); return allow },
    askAlice:async text=>{ calls.push({provider:'alice',text}); return response },
    askModel:async (profile,messages)=>{ calls.push({provider:profile.model,messages}); return {content:response} },
    searchImages,
    render:async (fn,params)=>{ renders.push({fn,params}); return dataUrl },
  })
  const put = async () => (await request({action:'import',files:[{name:'icon.png',data:photo}]}))[0]
  return {request,put,calls,approvals,renders,searches,dir}
}
function privateText(value, dir) {
  const text = JSON.stringify(value)
  assert.doesNotMatch(text,/data:image|iVBOR|image_url|input_image/)
  assert.ok(!text.includes(photo.toString('base64')))
  assert.ok(!text.includes(dir))
}
async function draft(f, selection = {}) {
  const source = await f.put()
  const result = await f.request({action:'compose',id:source.id,mode:'image',prompt,...selection})
  assert.equal(typeof result.text,'string')
  assert.ok(result.text.length)
  assert.ok(result.recolor)
  assert.equal(typeof result.recolor.token,'string')
  assert.ok(result.recolor.token.length)
  assert.equal(result.recolor.dataUrl,dataUrl)
  assert.equal(result.recolor.object,'стол')
  assert.equal(result.recolor.anchor,'bottom')
  assert.match(result.recolor.color,/^#[0-9a-f]{6}$/i)
  const [r,g,b] = result.recolor.color.slice(1).match(/../g).map(x=>parseInt(x,16))
  assert.ok(g > r && g > b,'proposed color must be green')
  assert.deepEqual((await f.request({action:'list'})).map(x=>x.id),[source.id])
  assert.equal(f.renders.length,0)
  assert.deepEqual(f.searches,[])
  assert.equal(f.calls.length,1)
  assert.equal(f.approvals.length,1)
  privateText(f.calls,f.dir)
  privateText(f.approvals,f.dir)
  if(f.calls[0].messages) {
    assert.ok(f.calls[0].messages.every(m=>typeof m.content === 'string'))
    assert.ok(f.calls[0].messages.some(m=>m.content.includes(prompt)))
  } else assert.ok(f.calls[0].text.includes(prompt))
  return {source,...result}
}

for(const selection of selections) for(const response of [valid,broken]) {
  test(`photo recolor stays local with ${selection.model || 'Alice'} and ${response === valid ? 'valid' : 'malformed'} planner response`,async t=>{
    const f = fixture(t,response)
    const {source,recolor} = await draft(f,selection)
    const {item,text} = await f.request({action:'applyRecolor',token:recolor.token,color:'#339952',tolerance:45,points:[]})
    assert.equal(typeof text,'string')
    assert.equal(item.kind,'image')
    assert.notEqual(item.id,source.id)
    assert.equal(item.parentId,source.id)
    assert.equal(f.renders.length,1)
    assert.equal(typeof f.renders[0].fn,'function')
    assert.equal(f.renders[0].params.dataUrl,dataUrl)
    assert.equal((await f.request({action:'preview',id:source.id})).dataUrl,dataUrl)
    assert.equal((await f.request({action:'preview',id:item.id})).dataUrl,dataUrl)
    assert.equal((await f.request({action:'list'})).length,2)
    await assert.rejects(f.request({action:'applyRecolor',token:recolor.token,color:'#339952',tolerance:45,points:[]}))
    assert.deepEqual([f.calls.length,f.approvals.length,f.renders.length,f.searches.length],[1,1,1,0])
  })
}

test('recolor rejects invalid colors and points without saving or consuming the token',async t=>{
  const f = fixture(t)
  const {recolor} = await draft(f)
  const apply = {action:'applyRecolor',token:recolor.token,color:'#339952',tolerance:45,points:[]}
  for(const color of ['',null,'green','#xyzxyz','#12345678',{},42])
    await assert.rejects(f.request({...apply,color}))
  for(const points of [null,{},'bad',Array(17).fill({x:0.5,y:0.5,exclude:false}),
    [{x:-0.1,y:0.5,exclude:false}],[{x:0.5,y:1.1,exclude:false}],
    [{x:'0.5',y:0.5,exclude:false}],[{x:NaN,y:0.5,exclude:false}],
    [{x:0.5,y:Infinity,exclude:false}],[{x:0.5,y:0.5,exclude:'false'}],
    [{y:0.5,exclude:false}],[{x:0.5,exclude:false}]])
    await assert.rejects(f.request({...apply,points}))
  assert.equal(f.renders.length,0)
  assert.equal((await f.request({action:'list'})).length,1)
  const points = Array.from({length:16},(_,i)=>({x:i/15,y:1-i/15,exclude:i%2===0}))
  const {item} = await f.request({...apply,points})
  assert.equal(item.kind,'image')
  assert.equal(f.renders.length,1)
  assert.equal(f.calls.length,1)
})

test('discarded and forged recolor tokens cannot edit an item',async t=>{
  const f = fixture(t)
  const {recolor} = await draft(f)
  await f.request({action:'discard',token:recolor.token})
  const other = await f.put()
  for(const token of [recolor.token,'forged',other.id,undefined])
    await assert.rejects(f.request({action:'applyRecolor',id:other.id,token,color:'#339952',tolerance:45,points:[]}))
  assert.equal(f.renders.length,0)
  assert.equal((await f.request({action:'list'})).length,2)
})

test('applyRecolor source is bound to the draft token rather than supplied id',async t=>{
  const f = fixture(t)
  const {source,recolor} = await draft(f)
  const other = await f.put()
  const {item} = await f.request({action:'applyRecolor',id:other.id,token:recolor.token,color:'#339952',tolerance:45,points:[]})
  assert.equal(item.parentId,source.id)
  assert.equal(f.renders.length,1)
})

for(const selection of selections) test(`refusing ${selection.model || 'Alice'} planning sends no photo or model request`,async t=>{
  const f = fixture(t,valid,false)
  const source = await f.put()
  await assert.rejects(f.request({action:'compose',id:source.id,mode:'image',prompt,...selection}))
  assert.equal(f.approvals.length,1)
  privateText(f.approvals,f.dir)
  assert.deepEqual([f.calls,f.searches,f.renders],[[],[],[]])
  assert.deepEqual((await f.request({action:'list'})).map(x=>x.id),[source.id])
})

test('an optional editor is offered separately from the main model, with consent for image bytes', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dem-editor-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const profiles=[{id:'editor',name:'Картинки',url:'https://editor.example/v1',type:'openai',models:['gpt-image-1']}]
  const transfers=[], approvals=[]
  let allow=false
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    transfers.push(url)
    assert.deepEqual(Buffer.from(await opts.body.get('image').arrayBuffer()),photo)
    assert.equal(opts.body.get('prompt'),'Добавь вазу на стол')
    return Response.json({data:[{b64_json:photo.toString('base64')}]})
  })
  const {request}=createStudio({dir,accounts:{visible:()=>profiles,active:async()=>profiles[0]},
    consent:async info=>{approvals.push(info);return info.free||allow},
    askAlice:async ()=>'{"imagePrompt":"Ваза на столе","imageQuery":"ваза стол"}'})
  const [file]=await request({action:'import',files:[{name:'table.png',data:photo}]})
  const {offer}=await request({action:'compose',mode:'image',id:file.id,prompt:'Добавь вазу на стол'})
  assert.equal(offer.editors[0].model,'gpt-image-1')
  const run={action:'applyEditor',token:offer.token,index:0}
  await assert.rejects(request({...run,index:4}))
  await assert.rejects(request(run),/отменена/)
  assert.match(approvals.at(-1).data,/изображение целиком/)
  assert.deepEqual(transfers,[])
  allow=true
  const result=await request(run)
  assert.equal(result.item.parentId,file.id)
  assert.deepEqual(transfers,['https://editor.example/v1/images/edits'])
  await assert.rejects(request(run))
})

test('a malformed artistic plan can still open the attached editor, never runs the invalid geometry',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dem-editor-plan-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const profile={id:'editor',name:'Картинки',url:'https://editor.example/v1',type:'openai',models:['gpt-image-1']}
  const {request}=createStudio({dir,accounts:{visible:()=>[profile]},
    consent:async()=>true,askAlice:async()=>broken})
  const [file]=await request({action:'import',files:[{name:'table.png',data:photo}]})
  const {offer}=await request({action:'compose',mode:'image',id:file.id,prompt:'Убери провод со стола'})
  assert.equal(offer.editors[0].model,'gpt-image-1')
  profile.url='https://other.example/v1'
  await assert.rejects(request({action:'applyEditor',token:offer.token,index:0}),/устарело/)
  assert.equal((await request({action:'list'})).length,1)
})

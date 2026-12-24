'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStudio } = require('../studio')
const photo = fs.readFileSync(path.resolve(__dirname, '../icon.png'))
const card = { title:'Etna', credit:'Яндекс Картинки · news.example.org', source:'https://news.example.org/gallery/Etna.jpg', data:photo }
const photos = [
  photo, fs.readFileSync(path.resolve(__dirname, '../build/icon.png')),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1kAAAAASUVORK5CYII=', 'base64'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=', 'base64'),
]
function media(queries = [], base = card) {
  const search = async query => { queries.push(query); return [base] }
  search.candidates = async query => {
    queries.push(query)
    return ['Coast','Skyline','Summit','Lava flow'].map((title,i) => ({
      title, description:'Public photo of '+title, width:960, height:720,
      source:base.source+'?index='+i, credit:base.credit,
    }))
  }
  search.download = async items => items.slice(0,3).map(hit=>({
    ...hit, data:photos[Number(hit.source.split('=').at(-1))],
  }))
  search.original = async hit => hit.data
  return search
}
const deck = {action:'compose', mode:'deck', prompt:'Презентация о вулканах'}
const image = {action:'compose', mode:'image', prompt:'Нарисуй вулкан'}
const local = {profile:'local',model:'qwen'}
const drawing = {profile:'cloud',model:'gpt-image-test'}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dem-flow-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const calls = [], queries = [], approvals = [], responses = []
  const profiles = [
    {id:'local',type:'ollama',url:'http://localhost:11434',models:['qwen']},
    {id:'cloud',type:'openai',url:'https://unit.invalid/v1',models:['gpt-image-test','other']},
    {id:'expired',type:'ollama',url:'http://localhost:11434',models:['qwen'],signedOut:true},
  ]
  const {request} = createStudio({dir,
    accounts:{visible:()=>profiles,active:async id=>profiles.find(p=>p.id===id)},
    consent:async info=>{ approvals.push(info);return true },
    askAlice:async text=>{ calls.push(['alice',text]);return responses.shift() },
    askModel:async (p,messages)=>{ calls.push([p.model,JSON.stringify(messages)]);return {content:responses.shift()} },
    searchImages:media(queries),
    render:async (_,params)=>params.dataUrl, ...options,
  })
  const put=async()=> (await request({action:'import',files:[{name:'photo.png',data:photo}]}))[0]
  return {request,dir,profiles,calls,queries,approvals,responses,put}
}
test('Alice works with zero profiles. Search waits for consent and applies the chosen real image to PPTX only once',async t=>{
  const {request,profiles,calls,queries,approvals,responses,dir}=fixture(t)
  profiles.length=0
  responses.push('json\nПереносить\nСвернуть\nКопировать\n{"slides":[{"title":"Вулкан Этна","body":"Лава","table":[],"chart":{},"image":"","imagePrompt":"Вулкан Этна","imageQuery":"Etna volcano sunset, Mount Etna lava flow"}]}')
  responses.push('json\nКопировать\n{"picks":[[4,3,2]]}')
  const {offer}=await request(deck)
  assert.equal(approvals.length,1)
  assert.match(approvals[0].recipient,/alice\.yandex\.ru/)
  assert.equal(calls[0][0],'alice')
  assert.ok(calls[0][1].includes(deck.prompt))
  assert.ok(!calls[0][1].includes(dir))
  assert.equal(offer.queries.length,1)
  assert.deepEqual(queries,[])
  assert.deepEqual(await request({action:'list'}),[])
  await assert.rejects(request({action:'search',token:'bad'}))
  assert.deepEqual(queries,[])
  const {choices}=await request({action:'search',token:offer.token,query:'other'})
  assert.deepEqual(queries,offer.queries)
  const options=choices.groups[0].options
  assert.deepEqual(options.map(x=>x.title),['Lava flow','Summit','Skyline'])
  assert.match(options[0].preview,/^data:image\/png;base64,/)
  assert.equal(options[0].credit,card.credit)
  assert.equal(options[0].data,undefined)
  await assert.rejects(request({action:'apply',token:choices.token,ids:['../../servers.json']}))
  const apply={action:'apply',token:choices.token,ids:[options[1].id]}
  const {item,text}=await request(apply)
  assert.match(text,/Яндекс Картинки/)
  assert.equal(item.count,1)
  const preview=await request({action:'preview',id:item.id})
  assert.equal(preview.slide.title,'Вулкан Этна')
  assert.ok(preview.slide.elements.some(el=>el.type==='image' && el.dataUrl))
  assert.equal((await request({action:'list'})).length,1)
  await assert.rejects(request(apply))
  assert.equal(calls.length,2)
  assert.equal(calls[1][0],'alice')
  assert.match(calls[1][1],/Лава/)
  assert.match(calls[1][1],/Lava flow/)
  assert.doesNotMatch(calls[1][1],/news\.example\.org|iVBOR|Яндекс Картинки/)
})
test('подготовка поиска Алисой и Qwen не выглядит как неудачная попытка нарисовать картинку', async t => {
  const {request,responses,queries}=fixture(t)
  for (const model of [{},local]) {
    responses.push('{"imageQuery":"Байкал зимой"}','{"slides":[{"title":"Этна","imageQuery":"Вулкан Этна"}]}')
    const photo=await request({...image,...model,prompt:'Найди фото Байкала зимой'})
    const slides=await request({...deck,...model})
    assert.deepEqual(photo.offer.queries,['Байкал зимой'])
    assert.deepEqual(slides.offer.queries,['Вулкан Этна'])
    for (const result of [photo,slides]) {
      assert.doesNotMatch(result.text,/не смогла|не удалось/i)
      assert.match(result.text,/не генерирует изображения/)
      assert.match(result.text,/Яндекс Картинки/)
    }
  }
  assert.deepEqual(queries,[])
})

test('unavailable generation in the image dialog allows refusal without browsing or disk output',async t=>{
  const {request,queries,responses,calls}=fixture(t)
  responses.push('Я не могу создавать изображения.')
  const {offer,text}=await request({...image,...local})
  assert.match(text,/поиск|найти/i)
  assert.equal(calls[0][0],'qwen')
  assert.ok(offer.queries[0].length)
  await request({action:'discard',token:offer.token})
  await assert.rejects(request({action:'search',token:offer.token}))
  assert.deepEqual(queries,[])
  assert.deepEqual(await request({action:'list'}),[])
})
test('uploaded photos support local AI edits and a search for a replacement never uploads the pixels',async t=>{
  const {request,put,calls,responses,queries}=fixture(t)
  const source=await put()
  responses.push('{"options":{"rotate":90}}','Я не умею рисовать картинки.')
  const edit=await request({...image,id:source.id,prompt:'Поверни на 90 градусов'})
  assert.equal(edit.item.parentId,source.id)
  const {offer}=await request({...image,id:source.id,prompt:'Добавь на фото вулкан'})
  const {choices}=await request({action:'search',token:offer.token})
  const answer=await request({action:'apply',token:choices.token,ids:[choices.groups[0].options[0].id]})
  assert.equal(answer.item.kind,'image')
  assert.match(answer.text,/news\.example\.org/)
  assert.doesNotMatch(JSON.stringify({calls,queries}),/iVBOR|base64,|photo\.png/)
  assert.equal((await request({action:'preview',id:source.id})).dataUrl,'data:image/png;base64,'+photo.toString('base64'))
})
test('an image model generates and edits after confirmation without a search or second provider',async t=>{
  const {request,put,calls,queries,approvals}=fixture(t)
  const paths=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    paths.push(url)
    if(url.endsWith('/edits')) assert.equal(opts.body.get('image').type,'image/png')
    return Response.json({data:[{b64_json:photo.toString('base64')}]})
  })
  assert.equal((await request({...image,...drawing})).item.kind,'image')
  const file=await put()
  assert.equal((await request({...image,...drawing,id:file.id})).item.parentId,file.id)
  assert.deepEqual(paths,['https://unit.invalid/v1/images/generations','https://unit.invalid/v1/images/edits'])
  assert.deepEqual(calls,[])
  assert.deepEqual(queries,[])
  assert.equal(approvals.length,2)
})
test('image-only model uses an approved Alice plan and embeds generated illustrations, no search',async t=>{
  const {request,approvals,responses,queries}=fixture(t)
  responses.push('{"slides":[{"title":"Этна","imagePrompt":"Mount Etna lava"}]}')
  let count=0
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'https://unit.invalid/v1/images/generations')
    count++
    return Response.json({data:[{b64_json:photo.toString('base64')}]})
  })
  const {item}=await request({...deck,...drawing})
  assert.ok((await request({action:'preview',id:item.id})).slide.elements.some(el=>el.type==='image'))
  assert.equal(count,1)
  assert.equal(approvals.length,2)
  assert.deepEqual(queries,[])
})
test('unsupported Images API offers search, while authentication errors do not trigger extra requests',async t=>{
  const {request,calls,queries}=fixture(t)
  let status=404
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status}))
  const {offer,text}=await request({...image,...drawing})
  assert.ok(offer.queries.length)
  assert.match(text,/не смогла создать изображение/)
  status=401
  await assert.rejects(request({...image,...drawing}),/401/)
  assert.deepEqual(calls,[])
  assert.deepEqual(queries,[])
})
test('no transfers on refused consent, secret, unlisted model, signed out or removed profile',async t=>{
  const {request,calls,approvals}=fixture(t,{consent:async info=>{approvals.push(info);return false}})
  for(const selection of [{...local,model:'other'},{...local,profile:'expired'},{...local,profile:'missing'}])
    await assert.rejects(request({...image,...selection}))
  await assert.rejects(request({...image,prompt:'password=ABC12345'}))
  assert.equal(approvals.length,0)
  await assert.rejects(request(deck),/отмен/)
  assert.equal(approvals.length,1)
  assert.deepEqual(calls,[])
})
test('empty image search can be repeated, cancellation discards a late response and leaves no file',async t=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  let count=0
  const searchImages=media()
  searchImages.candidates=async()=>{
    if(!count++) return []
    started.resolve()
    return gate.promise
  }
  const {request,responses}=fixture(t,{searchImages})
  responses.push('{"slides":[{"title":"Горы Камчатки"}]}')
  const {offer}=await request(deck)
  const search={action:'search',token:offer.token}
  const next = await request(search)
  assert.deepEqual(next.offer.queries,offer.queries)
  await assert.rejects(request(search),/устарело/)
  const pending=request({action:'search', token:next.offer.token})
  await started.promise
  await request({action:'cancel'})
  gate.resolve([card])
  await assert.rejects(pending,/Остановлено/)
  assert.deepEqual(await request({action:'list'}),[])
})

test('search accepts edited keywords only, with validated counts, while the two tabs keep separate drafts',async t=>{
  const {request,responses,queries}=fixture(t)
  responses.push('{"slides":[{"title":"Горы Камчатки"}]}','{"imagePrompt":"Вулкан Этна","imageQuery":"Etna volcano"}')
  const a=await request(deck), b=await request(image)
  for(const edited of [[],['http://invalid'],['Etna','password'],['token=abc'],['\u200b'],['123456789012345']])
    await assert.rejects(request({action:'search',token:a.offer.token,queries:edited}))
  assert.deepEqual(queries,[])
  const q = {action:'search',token:a.offer.token,queries:['Mount Etna']}
  const found=await request(q)
  assert.deepEqual(queries,q.queries)
  await assert.rejects(request(q))
  await request({action:'discard',token:b.offer.token})
  await request({action:'discard',token:found.choices.token})
})

test('retrying a failed PPTX apply does not duplicate credits or change the chosen candidate',async t=>{
  const {createFlow}=require('../studio-flow')
  const seen=[]
  const run=createFlow({
    consent:async()=>true, prepare:async()=>({kind:'create',payload:{task:'Volcano',images:[]},aliases:new Map()}),
    askAlice:async()=>JSON.stringify({slides:[{title:'Etna',notes:'Original'}]}),
    searchImages:media(),
    makeDeck:async(_,result,aliases)=>{
      seen.push([result.slides[0].notes,aliases.size])
      if(seen.length===1) throw Error('busy')
      return {id:'done'}
    },
  })
  const signal=new AbortController().signal
  const {offer}=await run(deck,signal)
  const {choices}=await run({action:'search',token:offer.token},signal)
  const apply={action:'apply',token:choices.token,ids:[choices.groups[0].options[0].id]}
  await assert.rejects(run(apply,signal),/busy/)
  await run(apply,signal)
  assert.deepEqual(seen[0],seen[1])
  assert.match(seen[0][0],/Original/)
  assert.match(seen[0][0],/Яндекс Картинки/)
})

test('Web Alice may put a line comment in the options, but cannot distort a proportional resize',async t=>{
  const {request,put,responses}=fixture(t,{render:async(_,params)=>{
    assert.equal(params.width,256)
    assert.equal(params.height,256)
    return params.dataUrl
  }})
  const source=await put()
  responses.push('json\nПереносить\nСвернуть\nКопировать\n{"options":{"width":256,"height":120, // Calculated ratio\n"format":"png"}}')
  const result=await request({...image,prompt:'Измени ширину картинки до 256 пикселей с сохранением пропорций',id:source.id})
  assert.equal(result.item.parentId,source.id)
  responses.push('text\nКопировать\n{"slides":[{"title":"Вулкан Этна","body":"https://example.org/page"}]}')
  assert.ok((await request(deck)).offer)
})

test('a deck model that explicitly refuses drawing can still plan text around the chosen photo',async t=>{
  const {request,calls,queries,approvals,responses}=fixture(t)
  responses.push('Я не могу рисовать изображения, но могу составить текст.', '{"picks":[[1,2,3]]}', '{"slides":[{"title":"Этна","body":"Действующий вулкан"}]}')
  const {offer}=await request({...deck,...local,prompt:'Создай презентацию о вулкане Этна'})
  assert.ok(offer?.queries.length)
  assert.equal(approvals.length,1)
  assert.equal(queries.length,0)
  const {choices}=await request({action:'search',token:offer.token})
  assert.equal(approvals.length,2)
  const {item}=await request({action:'apply',token:choices.token,ids:[choices.groups[0].options[0].id]})
  assert.equal(approvals.length,3)
  assert.equal(calls[1][0],'qwen')
  assert.doesNotMatch(calls[1][1],/iVBOR|news\.example\.org|base64,/)
  const preview=await request({action:'preview',id:item.id})
  assert.ok(preview.slide.elements.some(el=>el.type==='image' && el.dataUrl))
})
test('content questions about inserted images are not refusals',async t=>{
  const {request,responses}=fixture(t)
  const item=await request({action:'create',slides:[{title:'Озеро'}]})
  responses.push('{"answer":"На слайде «Озеро» нет изображения."}')
  assert.deepEqual(await request({...deck,id:item.id,prompt:'Есть ли картинки на слайде?'}),{text:'На слайде «Озеро» нет изображения.'})
})

test('image credits survive reopening, local edits and reusing a downloaded illustration on a slide',async t=>{
  const {request,dir,responses}=fixture(t)
  responses.push('{"imageQuery":"Etna lava"}')
  const {offer}=await request(image)
  const {choices}=await request({action:'search',token:offer.token})
  const {item}=await request({action:'apply',token:choices.token,ids:[choices.groups[0].options[0].id]})
  const reopened=createStudio({dir,render:async(_,params)=>params.dataUrl}).request
  const edited=await reopened({action:'transform',id:item.id,options:{flip:'vertical'}})
  const preview=await reopened({action:'preview',id:edited.id})
  assert.match(preview.credit,/Яндекс Картинки/)
  assert.match(preview.credit,/news\.example\.org/)
  const pptx=await reopened({action:'create',slides:[{title:'Этна',image:edited.id}]})
  const contents=fs.readFileSync(path.join(dir,'studio',pptx.id,'content'))
  const xml=require('../vendor/office').fflate.unzipSync(contents)['ppt/slides/slide1.xml']
  assert.match(Buffer.from(xml).toString(),/Яндекс Картинки/)
  assert.doesNotMatch(JSON.stringify(await reopened({action:'list'})),/news\.example\.org|base64,/)
})
test('a provider returning text instead of image bytes prompts for search without fetching remote URLs',async t=>{
  const {request,queries}=fixture(t)
  let calls=0
  t.mock.method(globalThis,'fetch',async url=>{
    calls++
    assert.equal(url,'https://unit.invalid/v1/images/generations')
    return Response.json({choices:[{message:{content:'No image support'}}]})
  })
  const {offer}=await request({...image,...drawing})
  assert.ok(offer.queries.length)
  assert.equal(calls,1)
  assert.deepEqual(queries,[])
})

test('one ranking request for all slides uses the original model and writes only the selected bytes to each slide',async t=>{
  const {request,queries,responses,calls,dir}=fixture(t)
  responses.push(JSON.stringify({slides:[
    {title:'Сицилия',body:'Вид побережья',imagePrompt:'Etna coast',imageQuery:'Mount Etna'},
    {title:'Извержение',bullets:['Потоки лавы'],imagePrompt:'Lava',imageQuery:'Mount Etna'},
  ]}), '{"picks":[[1,2,3],[4,2,1]]}')
  const {offer}=await request({...deck,...local})
  assert.equal(calls.length,1)
  assert.deepEqual(queries,[])
  const {choices,text}=await request({action:'search',token:offer.token,profile:'cloud',model:'other'})
  assert.deepEqual(queries,['Mount Etna'])
  assert.equal(calls.length,2)
  assert.equal(calls[1][0],'qwen')
  assert.match(calls[1][1],/Вид побережья/)
  assert.match(calls[1][1],/Потоки лавы/)
  assert.match(text,/модел/i)
  assert.doesNotMatch(text,/замен/i)
  const [a,b]=choices.groups
  assert.match(a.label,/Слайд 1.*Сицилия/)
  assert.match(b.label,/Слайд 2.*Извержение/)
  assert.deepEqual(a.options.map(o=>o.title),['Coast','Skyline','Summit'])
  assert.deepEqual(b.options.map(o=>o.title),['Lava flow','Skyline','Coast'])
  assert.doesNotMatch(JSON.stringify(choices),/Public photo|imagePrompt/)
  const apply={action:'apply',token:choices.token}
  for(const ids of [[],[a.options[0].id],[a.options[0].id,a.options[1].id],[b.options[0].id,a.options[0].id]])
    await assert.rejects(request({...apply,ids}),/Выберите/)
  assert.deepEqual(await request({action:'list'}),[])
  const {item}=await request({...apply,ids:[a.options[1].id,b.options[2].id]})
  for (const [slide,chosen] of [[0,a.options[1]],[1,b.options[2]]]) {
    const preview=await request({action:'preview',id:item.id,slide})
    assert.equal(preview.slide.elements.find(e=>e.type==='image').dataUrl,chosen.preview)
  }
  const zip=require('../vendor/office').fflate.unzipSync(fs.readFileSync(path.join(dir,'studio',item.id,'content')))
  const notes=i=>Buffer.from(zip['ppt/notesSlides/notesSlide'+i+'.xml']).toString()
  assert.match(notes(1),/Skyline/)
  assert.match(notes(2),/Coast/)
  assert.doesNotMatch(notes(1)+notes(2),/Summit|Lava flow/)
  assert.equal(calls.length,2)
})
test('insufficient distinct files do not silently become a shorter list or a completed presentation',async t=>{
  for (const before of [true,false]) {
    const searchImages=media(), original=searchImages.candidates
    if(before) searchImages.candidates=async q=>(await original(q)).slice(0,2)
    else searchImages.download=async()=>[card]
    const {request,responses,calls}=fixture(t,{searchImages})
    responses.push('{"slides":[{"title":"Горы Камчатки"}]}','{"picks":[[1,2,3]]}')
    const {offer}=await request(deck)
    const result=await request({action:'search',token:offer.token})
    assert.ok(result.offer)
    assert.notEqual(result.offer.token,offer.token)
    assert.match(result.text,/тр[иё]|3/)
    assert.equal(result.choices,undefined)
    assert.equal(calls.length,before?1:2)
    assert.deepEqual(await request({action:'list'}),[])
  }
})
test('if the user declines model ranking, or its reply is malformed, three local suggestions are labelled honestly',async t=>{
  for (const approved of [true,false]) {
    let count=0
    const {request,responses,calls}=fixture(t,{consent:async()=>++count===1||approved})
    responses.push('{"slides":[{"title":"Этна","imageQuery":"Lava flow"}]}','{"picks":[[1,1,1]]}')
    const {offer}=await request({...deck,...local})
    const result=await request({action:'search',token:offer.token})
    assert.equal(calls.length,approved?2:1)
    assert.equal(result.choices.groups[0].options.length,3)
    assert.equal(result.choices.groups[0].options[0].title,'Lava flow')
    assert.match(result.text,/локально/i)
  }
})
test('an aborted ranking request cannot download candidates or finish the deck',async t=>{
  const started=Promise.withResolvers(), stopped=Promise.withResolvers()
  const searchImages=media()
  let count=0,downloads=0
  searchImages.download=async()=>{downloads++;return []}
  const {request}=fixture(t,{searchImages,askAlice:async()=>{
    if(!count++)return '{"slides":[{"title":"Этна"}]}'
    started.resolve()
    return stopped.promise
  }})
  const {offer}=await request(deck)
  const work=request({action:'search',token:offer.token})
  await Promise.race([started.promise,work.then(()=>assert.fail('no ranking request'))])
  await request({action:'cancel'})
  stopped.resolve('{"picks":[[1,2,3]]}')
  await assert.rejects(work,/Остановлено/)
  assert.equal(downloads,0)
})

test('a replaced connection cannot receive context for a pending search', async t=>{
  const {request,profiles,calls,responses}=fixture(t)
  responses.push('{"slides":[{"title":"Вулкан Этна"}]}')
  const {offer}=await request({...deck,...local})
  profiles[0].url='https://changed.invalid'
  const result=await request({action:'search',token:offer.token})
  assert.match(result.text,/локально/)
  assert.equal(calls.length,1)
  assert.equal(result.choices.groups[0].options.length,3)
})

test('a replacement in an imported deck follows the correct slide after a move and leaves the original intact',async t=>{
  const {request,put,responses}=fixture(t)
  const image=await put()
  const original=await request({action:'create',slides:[{title:'Озеро'},{title:'Вулкан',image:image.id}]})
  responses.push(JSON.stringify({operations:[
    {op:'replaceImage',slide:1,index:0,imageQuery:'Lava flow'},
    {op:'move',slide:1,to:0},
  ]}), '{"picks":[[4,3,2]]}')
  const {offer}=await request({...deck,id:original.id,prompt:'На втором слайде замени фото на потоки лавы и перемести его в начало'})
  const {choices}=await request({action:'search',token:offer.token})
  assert.match(choices.groups[0].label,/Слайд 1.*Вулкан/)
  const selected=choices.groups[0].options[2]
  const {item}=await request({action:'apply',token:choices.token,ids:[selected.id]})
  const src=async(id,slide)=>(await request({action:'preview',id,slide})).slide.elements.find(el=>el.type==='image')?.dataUrl
  assert.equal(item.parentId,original.id)
  assert.ok(await src(item.id,0)===selected.preview)
  assert.equal(await src(item.id,1),undefined)
  assert.ok(await src(original.id,1)==='data:image/png;base64,'+photo.toString('base64'))
})

// Search always starts at the same listing, in the same order. Every new page
// must exclude earlier sources and content without moving the other slide.
function taggedPng(title, png = photos[3]) {
  const chunk = Buffer.from('tEXtTitle\0'+title)
  const size = Buffer.alloc(4), crc = Buffer.alloc(4)
  size.writeUInt32BE(chunk.length-4)
  crc.writeUInt32BE(require('node:zlib').crc32(chunk))
  return Buffer.concat([png.subarray(0,-12),size,chunk,crc,png.subarray(-12)])
}
function moreMedia() {
  const calls = [], loads = []
  const search = media()
  search.candidates = async (query, signal, excluded = new Set()) => {
    calls.push({query, sources:new Set(excluded)})
    return Array.from({length:10}, (_,i) => ({
      title:query + ' ' + i, description:'Public image ' + i,
      source:card.source + '?n=' + i, credit:card.credit,
    })).filter(hit=>!excluded.has(hit.source))
  }
  search.download = async (items, signal, limit, hashes = new Set()) => {
    loads.push({limit, hashes:new Set(hashes)})
    return items.slice(0,3).map(hit=>({
      ...hit, data:taggedPng(hit.title),
    }))
  }
  return {search,calls,loads}
}

async function startChoices(t, options = {}) {
  const provider = moreMedia()
  const f = fixture(t,{searchImages:provider.search,...options})
  f.responses.push(JSON.stringify({slides:[
    {title:'Вулкан', body:'Кратер Этны',imageQuery:'Etna'},
    {title:'Байкал', body:'Лёд и скалы',imageQuery:'Baikal'},
  ]}), '{"picks":[[1,2,3],[1,2,3]]}')
  const {offer} = await f.request({...deck,...local})
  const {choices} = await f.request({action:'search',token:offer.token,queries:['Mount Etna','Lake Baikal']})
  return {...f,choices,provider}
}

test('при замене недоступного фото DEM сообщает о локальном подборе при первом и повторном поиске', async t => {
  const {search}=moreMedia()
  const download=search.download
  // Первый из трёх выбранных моделью файлов недоступен. Вместо него показываем следующий.
  search.download=(items,...args)=>download(items.slice(1),...args)
  const {request,responses}=fixture(t,{searchImages:search})
  responses.push('{"slides":[{"title":"Этна","imageQuery":"Etna"}]}','{"picks":[[1,2,3]]}','{"picks":[[1,2,3]]}')
  const {offer}=await request(deck)
  const first=await request({action:'search',token:offer.token})
  const next=await request({action:'more',token:first.choices.token,index:0})
  for (const result of [first,next]) {
    const row=result.choices?.groups[0] ?? result.replacement.group
    assert.equal(row.options.length,3)
    assert.ok(row.options.every(item=>item.title!=='Etna 0'))
    assert.match(result.text,/Модель/)
    assert.match(result.text,/DEM.*замен/i)
    assert.doesNotMatch(result.text,/Модель подобрала три/)
  }
})

test('more searches and ranks only the requested slide, keeps the other selection and never recycles earlier choices', async t=>{
  const {request,choices,provider,calls,responses,approvals} = await startChoices(t)
  responses.push('{"picks":[[3,1,2]]}', '{"picks":[[1,2,3]]}')
  const [first, second]=choices.groups
  const keep=first.options[1]
  const more={action:'more',token:choices.token,index:1,queries:['unapproved'],model:'other',profile:'cloud'}
  const {replacement:a}=await request(more)
  assert.equal(a.index,1)
  assert.notEqual(a.token,choices.token)
  assert.equal(a.group.label,second.label)
  assert.equal(a.group.query,'Lake Baikal')
  assert.deepEqual(a.group.options.map(x=>x.title),['Lake Baikal 5','Lake Baikal 3','Lake Baikal 4'])
  assert.deepEqual(provider.calls.map(x=>x.query),['Mount Etna','Lake Baikal','Lake Baikal'])
  assert.deepEqual(provider.calls[2].sources,new Set(second.options.map(x=>x.source)))
  assert.equal(provider.loads[2].hashes.size,3)
  assert.equal(provider.loads[2].limit,provider.loads[1].limit)
  assert.equal(calls[2][0],'qwen')
  assert.match(calls[2][1],/Лёд и скалы/)
  assert.doesNotMatch(calls[2][1],/Этны|Mount Etna|unapproved|Lake Baikal 0/)
  assert.equal(approvals[2].prompt,'Lake Baikal')
  assert.doesNotMatch(JSON.stringify(a),/Mount Etna|Public image|hashes|sources/)
  await assert.rejects(request(more),/устарело/)
  await assert.rejects(request({action:'apply',token:a.token,ids:[keep.id,second.options[0].id]}),/Выберите/)
  const {replacement:b}=await request({...more,token:a.token})
  assert.equal(provider.loads[3].hashes.size,6)
  assert.equal(provider.calls[3].sources.size,6)
  assert.equal(new Set([...second.options,...a.group.options,...b.group.options].map(x=>x.preview)).size,9)
  assert.deepEqual(await request({action:'list'}),[])
  const pick=b.group.options[2]
  const {item}=await request({action:'apply',token:b.token,ids:[keep.id,pick.id]})
  for (const [slide,chosen] of [[0,keep],[1,pick]]) {
    const preview=await request({action:'preview',id:item.id,slide})
    assert.ok(preview.slide.elements.find(e=>e.type==='image').dataUrl===chosen.preview)
  }
  await assert.rejects(request({...more,token:b.token}),/устарело/)
})

test('each slide keeps its own search phrases, choices and history through refinement and ordinary more', async t=>{
  const {request,choices,provider,calls,responses,approvals}=await startChoices(t)
  responses.push(...Array(3).fill('{"picks":[[1,2,3]]}'))
  let token=choices.token
  const visit=async (index,args)=>{
    const {replacement}=await request({index,token,...args})
    assert.equal(replacement.index,index)
    token=replacement.token
    return replacement.group
  }
  const first=await visit(0,{action:'more',query:'Etna lava'})
  const old=token
  const refined=await visit(1,{action:'more',query:'  Baikal   ice ',profile:'cloud',model:'other'})
  assert.deepEqual([refined.query,refined.page,refined.pageCount],['Baikal ice',1,2])
  assert.equal(refined.label,choices.groups[1].label)
  assert.deepEqual(refined.options.map(x=>x.title),['Baikal ice 3','Baikal ice 4','Baikal ice 5'])
  assert.deepEqual(provider.calls.map(x=>x.query),['Mount Etna','Lake Baikal','Etna lava','Baikal ice'])
  assert.deepEqual(provider.calls.at(-1).sources,new Set(choices.groups[1].options.map(x=>x.source)))
  assert.equal(provider.loads.at(-1).hashes.size,3)
  assert.equal(approvals.at(-1).prompt,'Baikal ice')
  assert.equal(calls.at(-1)[0],'qwen')
  assert.match(calls.at(-1)[1],/Лёд и скалы/)
  assert.doesNotMatch(calls.at(-1)[1],/Etna|Этны|Lake Baikal/)
  await assert.rejects(request({action:'more',index:1,token:old,query:'Stale'}),/устарело/)
  const back=await visit(1,{action:'choicePage',page:0})
  assert.deepEqual(back,{...choices.groups[1],pageCount:2})
  const third=await visit(1,{action:'more'})
  assert.equal(third.query,'Lake Baikal')
  assert.equal(third.page,2)
  assert.equal(provider.calls.at(-1).query,'Lake Baikal')
  assert.equal(provider.calls.at(-1).sources.size,6)
  assert.equal(provider.loads.at(-1).hashes.size,6)
  assert.deepEqual(await visit(1,{action:'choicePage',page:1}),{...refined,pageCount:3})
  assert.equal((await visit(0,{action:'choicePage',page:0})).query,'Mount Etna')
  assert.deepEqual(await visit(0,{action:'choicePage',page:1}),first)
  assert.deepEqual([provider.calls.length,provider.loads.length,calls.length,approvals.length],[5,5,5,5])
  const picked=[first.options[1],refined.options[2]]
  const {item}=await request({action:'apply',token,ids:picked.map(x=>x.id)})
  for (const [slide,chosen] of picked.entries()) {
    const preview=await request({action:'preview',id:item.id,slide})
    assert.ok(preview.slide.elements.find(e=>e.type==='image').dataUrl===chosen.preview)
  }
})

test('invalid or failed refinements cannot change the active search or lose old results',async t=>{
  const {request,choices,provider,calls,responses}=await startChoices(t)
  const more={action:'more',index:1,token:choices.token}
  for(const query of [null,4,{},['ice'],'','   ','---','a'.repeat(101),'https://invalid','123456789012345','Bearer testtoken'])
    await assert.rejects(request({...more,query}),/ключевые слова/)
  assert.deepEqual([provider.calls.length,provider.loads.length,calls.length],[2,2,2])
  const original=provider.search.candidates
  provider.search.candidates=async query=>{assert.equal(query,'Байкал зимой');return []}
  await assert.rejects(request({...more,query:'Байкал зимой'}),/три новых/)
  provider.search.candidates=original
  responses.push('{"picks":[[1,2,3]]}')
  const {replacement:fresh}=await request(more)
  assert.equal(fresh.group.query,'Lake Baikal')
  assert.equal(fresh.group.pageCount,2)
  const {replacement:back}=await request({action:'choicePage',index:1,token:fresh.token,page:0})
  assert.deepEqual(back.group,{...choices.groups[1],pageCount:2})
  await request({action:'discard',token:back.token})
})

test('incomplete new listings, duplicates and failed downloads preserve the entire previous offer',async t=>{
  const {request,choices,provider,calls,responses}=await startChoices(t)
  const {search}=provider, original=search.candidates, download=search.download
  const more={action:'more',token:choices.token,index:0}
  search.candidates=async(...args)=>(await original(...args)).slice(0,2)
  await assert.rejects(request(more),/три новых/)
  assert.equal(calls.length,2)
  search.candidates=original
  responses.push('{"picks":[[1,2,3]]}', '{"picks":[[1,2,3]]}')
  search.download=async(...args)=>{
    const files=await download(...args)
    files[0].data=Buffer.from(choices.groups[0].options[0].preview.split(',')[1],'base64')
    return files
  }
  await assert.rejects(request(more),/три новых/)
  search.download=async()=>{throw Error('Сеть недоступна')}
  await assert.rejects(request(more),/Сеть недоступна/)
  assert.deepEqual(provider.calls.slice(2).map(x=>x.sources.size),[3,3,3])
  const {item}=await request({action:'apply',token:choices.token,ids:choices.groups.map(g=>g.options[1].id)})
  assert.equal(item.count,2)
})

test('standalone photos refine, repeat and restore selections without sending the search to a model', async t=>{
  const provider=moreMedia()
  const {request,calls,approvals,responses,profiles,put}=fixture(t,{searchImages:provider.search})
  const original=await put()
  responses.push('{"imageQuery":"Etna"}')
  const {offer}=await request({...image,...local,id:original.id})
  const {choices}=await request({action:'search',token:offer.token,queries:['Mount Etna']})
  const first=choices.groups[0]
  assert.equal(first.options.length,1)
  profiles.length=0
  let token=choices.token
  const visit=async args=>{
    const {replacement}=await request({...args,token,index:0})
    assert.notEqual(replacement.token,token)
    token=replacement.token
    return replacement.group
  }
  const next=await visit({action:'more'})
  assert.equal(next.options.length,3)
  assert.equal(next.query,'Mount Etna')
  assert.deepEqual(provider.calls[0].sources,new Set([first.options[0].source]))
  await assert.rejects(request({action:'more',index:0,token:choices.token}),/устарело/)
  const refined=await visit({action:'more',query:' Etna   lava '})
  assert.deepEqual([refined.query,refined.page,refined.pageCount],['Etna lava',2,3])
  assert.equal(refined.options.length,3)
  assert.equal(new Set([...first.options,...next.options,...refined.options].map(x=>x.preview)).size,7)
  const back=await visit({action:'choicePage',page:0})
  assert.deepEqual(back,{...first,pageCount:3})
  assert.deepEqual(await visit({action:'choicePage',page:2}),refined)
  assert.deepEqual(await visit({action:'choicePage',page:1}),{...next,pageCount:3})
  assert.equal(provider.calls.length,2)
  assert.equal(provider.loads.length,2)
  const last=await visit({action:'more'})
  assert.deepEqual([last.page,last.pageCount],[3,4])
  assert.deepEqual(provider.calls.map(x=>x.query),['Mount Etna','Etna lava','Mount Etna'])
  assert.deepEqual(provider.calls.map(x=>x.sources.size),[1,4,7])
  assert.deepEqual(provider.loads.map(x=>x.hashes.size),[1,4,7])
  assert.equal((await request({action:'list'})).length,1)
  const selected=refined.options[2]
  await assert.rejects(request({action:'apply',token,ids:[selected.id]}),/Выберите/)
  assert.deepEqual(await visit({action:'choicePage',page:2}),{...refined,pageCount:4})
  const {item}=await request({action:'apply',token,ids:[selected.id]})
  assert.equal(item.parentId,original.id)
  const preview=await request({action:'preview',id:item.id})
  assert.equal(preview.dataUrl,selected.preview)
  assert.equal(preview.credit,[selected.title,selected.credit,selected.source].join(' · '))
  assert.ok((await request({action:'preview',id:original.id})).dataUrl==='data:image/png;base64,'+photo.toString('base64'))
  await assert.rejects(visit({action:'choicePage',page:1}),/устарело/)
  assert.deepEqual([calls.length,approvals.length,provider.calls.length,provider.loads.length],[1,1,3,3])
})

test('incomplete, invalid and stopped image refinements leave the current photo and history available',async t=>{
  const provider=moreMedia()
  const {request,responses,calls}=fixture(t,{searchImages:provider.search})
  responses.push('{"imageQuery":"Etna"}')
  const {offer}=await request(image)
  const {choices}=await request({action:'search',token:offer.token})
  const more={action:'more',index:0,token:choices.token}
  for (const query of ['','https://invalid','my password test123','x'.repeat(101)])
    await assert.rejects(request({...more,query}),/ключевые слова/)
  assert.equal(provider.calls.length,0)
  const {replacement}=await request(more)
  const refine={...more,token:replacement.token,query:'Ice'}
  provider.search.download=async()=>[card]
  await assert.rejects(request(refine),/три новых/)
  provider.search.candidates=async()=>[]
  await assert.rejects(request(refine),/три новых/)
  const started=Promise.withResolvers(), stopped=Promise.withResolvers()
  provider.search.candidates=async()=>{started.resolve();return stopped.promise}
  const job=request(refine)
  await Promise.race([started.promise,job.then(()=>assert.fail('expected a search'))])
  await request({action:'cancel'})
  stopped.resolve([])
  await assert.rejects(job,/Остановлено/)
  const {replacement:back}=await request({action:'choicePage',index:0,token:replacement.token,page:0})
  assert.deepEqual(back.group,{...choices.groups[0],pageCount:2})
  const chosen=back.group.options[0]
  const {item}=await request({action:'apply',token:back.token,ids:[chosen.id]})
  assert.ok((await request({action:'preview',id:item.id})).dataUrl===chosen.preview)
  assert.equal(calls.length,1)
})

test('more rejects requests before search and invalid groups in both tabs without browsing', async t=>{
  const {request,queries,responses}=fixture(t)
  responses.push('{"slides":[{"title":"Вулкан Этна"}]}','{"picks":[[1,2,3]]}','{"imageQuery":"Etna"}')
  const {offer}=await request(deck)
  const more=(token,index)=>request({action:'more',token,index})
  await assert.rejects(more(offer.token,0),/иллюстрац/)
  assert.deepEqual(queries,[])
  const {choices}=await request({action:'search',token:offer.token})
  for(const index of [undefined,null,-1,1,'0',0.5,NaN]) await assert.rejects(more(choices.token,index),/иллюстрац/)
  const second=await request(image)
  const photo=await request({action:'search',token:second.offer.token})
  await assert.rejects(more(photo.choices.token,1),/иллюстрац/)
  assert.equal(queries.length,2)
})

test('stopping a refresh before it returns leaves all original ids valid',async t=>{
  const {request,choices,provider,responses}=await startChoices(t)
  const started=Promise.withResolvers(), stopped=Promise.withResolvers()
  responses.push('{"picks":[[3,2,1]]}')
  provider.search.download=async()=>{ started.resolve(); return stopped.promise }
  const work=request({action:'more',token:choices.token,index:1})
  await Promise.race([started.promise,work.then(()=>assert.fail('expected a download'))])
  await request({action:'cancel'})
  stopped.resolve([])
  await assert.rejects(work,/Остановлено/)
  const {item}=await request({action:'apply',token:choices.token,ids:choices.groups.map(g=>g.options[0].id)})
  assert.equal(item.count,2)
})

test('cached navigation restores exact options and exports a previously shown photo without contacting any provider', async t=>{
  const {request,choices,provider,calls,approvals,responses,profiles,dir}=await startChoices(t)
  const [first,second]=choices.groups
  assert.deepEqual([second.page,second.pageCount],[0,1])
  responses.push('{"picks":[[3,1,2]]}')
  const {replacement:fresh}=await request({action:'more',index:1,token:choices.token})
  assert.deepEqual([fresh.group.page,fresh.group.pageCount],[1,2])
  // Make even the selected model unavailable after the second batch arrives.
  profiles.length=0
  const visit=async (token,page)=> (await request({action:'choicePage',token,index:1,page})).replacement
  const back=await visit(fresh.token,0)
  assert.equal(back.index,1)
  assert.notEqual(back.token,fresh.token)
  assert.deepEqual(back.group,{...second,pageCount:2})
  assert.doesNotMatch(JSON.stringify(back),/Mount Etna|hashes|sources|Public image|"pages"/)
  await assert.rejects(visit(fresh.token,0),/устарело/)
  const kept=first.options[1]
  await assert.rejects(request({action:'apply',token:back.token,ids:[kept.id,fresh.group.options[0].id]}),/Выберите/)
  const next=await visit(back.token,1)
  assert.deepEqual(next.group,fresh.group)
  const restored=await visit(next.token,0)
  assert.deepEqual(restored.group.options,second.options)
  assert.deepEqual([provider.calls.length,provider.loads.length,calls.length,approvals.length],[3,3,3,3])
  assert.deepEqual(await request({action:'list'}),[])
  const chosen=second.options[2]
  const {item}=await request({action:'apply',token:restored.token,ids:[kept.id,chosen.id]})
  for(const [slide,photo] of [[0,kept],[1,chosen]]) {
    const preview=await request({action:'preview',id:item.id,slide})
    assert.ok(preview.slide.elements.find(e=>e.type==='image').dataUrl===photo.preview)
  }
  const zip=require('../vendor/office').fflate.unzipSync(fs.readFileSync(path.join(dir,'studio',item.id,'content')))
  const notes=Buffer.from(zip['ppt/notesSlides/notesSlide2.xml']).toString()
  assert.match(notes,/Lake Baikal 2/)
  assert.doesNotMatch(notes,/Lake Baikal [345]/)
  await assert.rejects(visit(restored.token,1),/устарело/)
})

test('more from an older page appends a set, retains forward pages, and excludes all previous results for this slide',async t=>{
  const {request,choices,provider,responses}=await startChoices(t)
  responses.push(...Array(3).fill('{"picks":[[1,2,3]]}'))
  let token=choices.token
  const move=async(index,page)=>{
    const args=page===undefined?{action:'more'}:{action:'choicePage',page}
    const {replacement}=await request({...args,index,token})
    assert.notEqual(token,replacement.token)
    token=replacement.token
    return replacement.group
  }
  const second=await move(1)
  const firstRefreshed=await move(0)
  const prev=await move(1,0)
  assert.deepEqual(prev.options,choices.groups[1].options)
  const third=await move(1)
  assert.deepEqual([third.page,third.pageCount],[2,3])
  assert.equal(new Set([...prev.options,...second.options,...third.options].map(x=>x.preview)).size,9)
  assert.equal(provider.calls.at(-1).sources.size,6)
  assert.equal(provider.loads.at(-1).hashes.size,6)
  const middle=await move(1,1)
  assert.deepEqual(middle,{...second,pageCount:3})
  assert.deepEqual((await move(0,0)).options,choices.groups[0].options)
  assert.deepEqual(await move(0,1),firstRefreshed)
  assert.equal(provider.calls.length,5)
  assert.equal(provider.loads.length,5)
  await assert.rejects(move(1),/три новых/)
  assert.deepEqual(await move(1,2),third)
  await request({action:'discard',token})
  await assert.rejects(move(1,1),/устарело/)
})

test('choice history rejects missing or invalid pages and wrong rows in both tabs without changing the draft',async t=>{
  const {request,choices,provider,responses}=await startChoices(t)
  responses.push('{"picks":[[1,2,3]]}', '{"imageQuery":"Etna"}')
  const {replacement}=await request({action:'more',token:choices.token,index:1})
  const get=(index,page,token=replacement.token)=>request({action:'choicePage',index,page,token})
  for(const value of [-1,0.5,'0',null,undefined,NaN,2,Infinity]) {
    await assert.rejects(get(1,value),/набор/)
    await assert.rejects(get(value,0),/иллюстрац/)
  }
  await assert.rejects(get(0,1),/набор/)
  await assert.rejects(get(1,1),/набор/)
  assert.equal(provider.calls.length,3)
  const {offer}=await request(image)
  await assert.rejects(get(0,0,offer.token),/иллюстрац/)
  const picture=await request({action:'search',token:offer.token})
  await assert.rejects(get(0,0,picture.choices.token),/набор/)
  await assert.rejects(get(1,0,picture.choices.token),/иллюстрац/)
  assert.deepEqual((await get(1,0)).replacement.group.options,choices.groups[1].options)
})

test('предложение и согласие на ранжирование называют Яндекс Картинки без сокращений', async t => {
  const {request,responses,approvals} = fixture(t)
  const query = 'Вулкан Этна на рассвете вид с побережья Сицилии'
  responses.push(JSON.stringify({slides:[{title:'Этна',imageQuery:query}]}), '{"picks":[[1,2,3]]}')
  const {offer,text} = await request(deck)
  assert.deepEqual(offer.queries,[query])
  assert.match(text,/Яндекс Картинки/)
  assert.match(text,/целиком, без сокращений/)
  assert.doesNotMatch(text,/Wikimedia|Commons|первые два слова/)
  await request({action:'search',token:offer.token})
  assert.match(approvals.at(-1).data,/Яндекс Картинок/)
  assert.doesNotMatch(approvals.at(-1).data,/Wikimedia|Commons/)
})

test('источник Яндекс Картинок сохраняется при применении и повторном открытии изображения', async t => {
  const hit = {...card,credit:'Яндекс Картинки · example.test',source:'https://example.test/etna'}
  const {request,responses} = fixture(t,{searchImages:media([],hit)})
  responses.push('{"imageQuery":"Вулкан Этна"}')
  const {offer} = await request(image)
  const {choices} = await request({action:'search',token:offer.token})
  const selected = choices.groups[0].options[0]
  assert.equal(selected.credit,hit.credit)
  assert.equal(selected.source,hit.source)
  const {item,text} = await request({action:'apply',token:choices.token,ids:[selected.id]})
  assert.match(text,/Яндекс Картинки/)
  const preview = await request({action:'preview',id:item.id})
  assert.equal(preview.credit,[hit.title,hit.credit,hit.source].join(' · '))
  assert.doesNotMatch(preview.credit,/CC BY|Commons/)
})

// Model the provider's private association with the exact returned hit objects.
function originalMedia() {
  const {search}=moreMedia(), download=search.download
  const originals=new WeakMap(), hits=[], loads=[]
  let failure=null, gate=null
  const register=hit=>{
    const data=taggedPng('original '+hit.title,photo)
    originals.set(hit,data); hits.push(hit)
    return hit
  }
  const provider=async query=>[register({...card,title:query,data:taggedPng('preview '+query)})]
  provider.candidates=search.candidates
  provider.download=async(...args)=>(await download(...args)).map(register)
  provider.original=async(hit,signal)=>{
    assert.ok(originals.has(hit),'original must receive the exact private provider hit')
    assert.ok(signal instanceof AbortSignal)
    loads.push(hit)
    if(gate) await gate(signal)
    if(failure?.(hit)) throw Error('https://secret.invalid/full.jpg?token=private-original')
    return originals.get(hit)
  }
  return {search:provider,hits,loads,originals,setFailure:value=>{failure=value},setGate:value=>{gate=value}}
}
const pngUrl=data=>'data:image/png;base64,'+data.toString('base64')
const originalError=error=>{
  assert.match(error.message,/оригинал/i)
  assert.doesNotMatch(error.message,/secret\.invalid|private-original/)
  return true
}

test('original photo is fetched only after a valid final selection using the private provider hit',async t=>{
  const provider=originalMedia()
  const {request,responses,dir}=fixture(t,{searchImages:provider.search})
  responses.push('{"imageQuery":"Etna"}')
  const {offer}=await request(image)
  const {choices}=await request({action:'search',token:offer.token})
  const selected=choices.groups[0].options[0], hit=provider.hits[0]
  assert.equal(selected.preview,pngUrl(hit.data))
  assert.deepEqual(provider.loads,[])
  await assert.rejects(request({action:'apply',token:choices.token,ids:['https://secret.invalid/full.jpg']}))
  assert.deepEqual(provider.loads,[])
  assert.deepEqual(await request({action:'list'}),[])
  const {item}=await request({action:'apply',token:choices.token,ids:[selected.id]})
  assert.deepEqual(provider.loads,[hit])
  assert.equal((await request({action:'preview',id:item.id})).dataUrl,pngUrl(provider.originals.get(hit)))
  assert.deepEqual(fs.readFileSync(path.join(dir,'studio',item.id,'content')),provider.originals.get(hit))
  assert.notDeepEqual(provider.originals.get(hit),hit.data)
})

test('all slide originals replace previews in the saved deck and PPTX, without loading unselected hits',async t=>{
  const provider=originalMedia()
  const {request,choices,dir}=await startChoices(t,{searchImages:provider.search})
  const selected=choices.groups.map((group,i)=>group.options[i+1])
  const hits=selected.map(option=>provider.hits.find(hit=>hit.title===option.title))
  assert.deepEqual(selected.map(option=>option.preview),hits.map(hit=>pngUrl(hit.data)))
  assert.deepEqual(provider.loads,[])
  await assert.rejects(request({action:'apply',token:choices.token,ids:[selected[0].id,'forged']}))
  assert.deepEqual(provider.loads,[])
  const {item}=await request({action:'apply',token:choices.token,ids:selected.map(option=>option.id)})
  assert.deepEqual(new Set(provider.loads),new Set(hits))
  for(const [slide,hit] of hits.entries()) {
    const preview=await request({action:'preview',id:item.id,slide})
    assert.equal(preview.slide.elements.find(e=>e.type==='image').dataUrl,pngUrl(provider.originals.get(hit)))
  }
  const zip=require('../vendor/office').fflate.unzipSync(fs.readFileSync(path.join(dir,'studio',item.id,'content')))
  const embedded=Object.entries(zip).filter(([name])=>name.startsWith('ppt/media/')).map(([,data])=>Buffer.from(data))
  for(const hit of hits) assert.ok(embedded.some(data=>data.equals(provider.originals.get(hit))))
  for(const hit of provider.hits) assert.ok(!embedded.some(data=>data.equals(hit.data)))
})

for(const changeSelection of [false,true]) test('failed original saves nothing and permits '+(changeSelection?'another selection':'retry')+' with the same token',async t=>{
  const provider=originalMedia()
  const {request,choices}=await startChoices(t,{searchImages:provider.search})
  const selected=choices.groups.map(group=>group.options[0])
  const failing=provider.hits.find(hit=>hit.title===selected[1].title)
  provider.setFailure(hit=>hit===failing)
  const apply={action:'apply',token:choices.token,ids:selected.map(option=>option.id)}
  await assert.rejects(request(apply),originalError)
  assert.deepEqual(await request({action:'list'}),[])
  if(changeSelection) apply.ids[1]=choices.groups[1].options[1].id
  else provider.setFailure(null)
  const {item}=await request(apply)
  assert.equal(item.count,2)
  assert.equal(provider.loads.filter(hit=>hit.title===selected[0].title).length,1)
  assert.equal((await request({action:'list'})).length,1)
})

test('cancelling an original download saves nothing and retains the selection token',async t=>{
  const provider=originalMedia(), started=Promise.withResolvers(), stopped=Promise.withResolvers()
  const {request,responses}=fixture(t,{searchImages:provider.search})
  responses.push('{"imageQuery":"Etna"}')
  const {offer}=await request(image)
  const {choices}=await request({action:'search',token:offer.token})
  const apply={action:'apply',token:choices.token,ids:[choices.groups[0].options[0].id]}
  provider.setGate(async signal=>{started.resolve(signal);await stopped.promise})
  const work=request(apply)
  const signal=await Promise.race([started.promise,work.then(()=>assert.fail('expected original download'))])
  assert.deepEqual(await request({action:'list'}),[])
  await request({action:'cancel'})
  assert.equal(signal.aborted,true)
  stopped.resolve()
  await assert.rejects(work,/Остановлено/)
  assert.deepEqual(await request({action:'list'}),[])
  provider.setGate(null)
  assert.equal((await request(apply)).item.kind,'image')
})

const flux = {profile:'dem-flux',model:'flux2-klein-4b'}
test('FLUX edits only selected photos locally, with a longer deadline and no planning or search',async t=>{
  const timeouts=[]
  const timeout=AbortSignal.timeout
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return timeout(ms)})
  const edits=[]
  const {request,put,calls,queries,approvals}=fixture(t,{localEditor:async(data,prompt,signal)=>{
    signal.throwIfAborted()
    edits.push(prompt)
    assert.deepEqual(data,photo)
    return photos[2]
  }})
  const file=await put()
  assert.equal(timeouts.at(-1),300000)
  const args={...image,...flux,prompt:'Перекрась стол в зелёный'}
  await assert.rejects(request(args),/фото/)
  await assert.rejects(request({...args,mode:'deck'}),/фото/)
  await assert.rejects(request({...args,id:file.id,model:'other'}))
  const {item,text}=await request({...args,id:file.id})
  assert.equal(timeouts.at(-1),3600000)
  assert.match(text,/локально/)
  assert.equal(item.parentId,file.id)
  assert.deepEqual(edits,[args.prompt])
  assert.deepEqual([calls,queries,approvals],[[],[],[]])
})
test('hybrid mode offers FLUX first and binds the edit to the source file and original prompt',async t=>{
  const edits=[]
  const timeouts=[]
  const timeout=AbortSignal.timeout
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return timeout(ms)})
  const {request,put,responses,queries,approvals}=fixture(t,{localEditor:async(data,prompt)=>{
    assert.deepEqual(data,photo)
    edits.push(prompt)
    return photos[2]
  }})
  const file=await put()
  const prompt='Добавь вазу на стол'
  for (const reply of ['{"imageQuery":"ваза"}','Не могу рисовать','bad plan']) {
    responses.push(reply)
    const {offer,text}=await request({...image,id:file.id,prompt})
    assert.deepEqual(offer.editors.map(x=>x.model),[flux.model,drawing.model])
    assert.match(text,/локально/)
    assert.equal(edits.length,0)
    const apply={action:'applyEditor',index:0,token:offer.token,id:'other',prompt:'other'}
    assert.equal((await request(apply)).item.parentId,file.id)
    assert.equal(timeouts.at(-1),3600000)
    assert.deepEqual(edits.splice(0),[prompt])
    await assert.rejects(request(apply),/устарело/)
  }
  assert.equal(approvals.length,3)
  assert.deepEqual(queries,[])
})
test('failed text planning offers a local edit, respecting refused consent and cancellation',async t=>{
  let allow=true
  const {request,put}=fixture(t,{consent:async()=>allow,askAlice:async()=>{throw Error('offline')},
    localEditor:async(_,__,signal)=>{
      request({action:'cancel'})
      signal.throwIfAborted()
    }})
  const args={...image,id:(await put()).id,prompt:'Замени фон на пляж'}
  allow=false
  await assert.rejects(request(args),/отмен/)
  allow=true
  const {offer}=await request(args)
  assert.equal(offer.editors[0].model,flux.model)
  await assert.rejects(request({action:'applyEditor',token:offer.token,index:0}),/Остановлено/)
  assert.equal((await request({action:'list'})).length,1)
})

test('unsupported Images API offers FLUX for edits only, and never starts it automatically',async t=>{
  const {request,put}=fixture(t,{localEditor:async()=>assert.fail('automatic edit')})
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:404}))
  assert.equal((await request({...image,...drawing})).offer.editors,undefined)
  const {offer}=await request({...image,...drawing,id:(await put()).id,prompt:'Измени фон на фото'})
  assert.deepEqual(offer.editors.map(x=>x.model),[flux.model])
  assert.equal(offer.editors[0].local,true)
})

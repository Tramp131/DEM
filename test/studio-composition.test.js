'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { composeMessages, parseComposition, queryFallback } = require('../studio-composition')
const payload = { task: 'Солнечная энергия', images: [] }
const parse = (value, kind = 'create', input = payload) =>
  parseComposition({ content: JSON.stringify(value) }, kind, input)

test('messages request meaningful safe illustrations using plain text models', () => {
  for (const kind of ['create', 'edit', 'image', 'transform']) {
    const messages = composeMessages(kind, {
      ...payload, slides: [{ texts: ['Энергия'], images: [] }],
      image: { width: 800, height: 600, mime: 'image/png' },
    })
    assert.deepEqual(messages.map(item => item.role), ['system', 'user'])
    assert.match(messages[0].content, /иллюстрац/i)
    assert.equal(JSON.parse(messages[1].content).task, payload.task)
    assert.doesNotMatch(messages[0].content, /ручн|image1/)
    if (kind === 'image') assert.doesNotMatch(messages[0].content, /PowerPoint|options|operations/)
    if (kind === 'create') assert.doesNotMatch(messages[0].content, /"options"|"operations"/)
    if (kind === 'transform') assert.doesNotMatch(messages[0].content, /PowerPoint|slideData/)
  }
})

test('missing illustrations are distributed across key slides with bounded safe targets', () => {
  const { result, targets } = parse({
    slides: Array.from({ length: 12 }, (_, index) => ({ title: 'Solar energy ' + index, body: 'Clean energy' })),
  })
  assert.equal(targets.length, 4)
  assert.equal(targets[0].field, result.slides[0])
  assert.equal(targets.at(-1).field, result.slides.at(-1))
  for (const item of targets) {
    assert.ok(item.prompt.length <= 1000)
    assert.ok(item.query.length > 0)
    assert.ok(item.query.length <= 100)
  }
})

test('attachments are used once; missing illustrations get new targets', () => {
  const input = { ...payload, images: [{ alias: 'image1', width: 10, height: 10 }] }
  const { result, targets } = parse({ slides: [{ title: 'Sun' }, { title: 'Panels' }] }, 'create', input)
  assert.equal(result.slides[0].image, 'image1')
  assert.equal(result.slides[1].image, undefined)
  assert.equal(targets.length, 1)
  assert.throws(() => parse({ slides: [{ title: 'Sun', image: '/tmp/photo.png' }] }, 'create', input))
})

test('targets are references and missing prompt/query recover by slide topic', () => {
  const { result, targets } = parse({
    slides: [{ title: 'Solar panels', imagePrompt: 'Solar panels in a field', imageQuery: 'solar panels' }],
  })
  assert.equal(targets[0].field, result.slides[0])
  assert.equal(targets[0].query, 'solar panels')
  assert.equal(result.slides[0].imagePrompt, undefined)
  targets[0].field.image = 'image2'
  assert.equal(result.slides[0].image, 'image2')
})

test('text models may emit placeholder aliases alongside valid image descriptions', () => {
  const { result, targets } = parse({ slides: [{
    title: 'Etna', image: 'image1', imagePrompt: 'Etna volcano sunset',
    imageQuery: 'Etna volcano sunset Sicily aerial view',
  }] })
  assert.equal(result.slides[0].image, undefined)
  assert.equal(targets[0].query, 'Etna volcano sunset Sicily aerial view')
  assert.throws(() => parse({ slides: [{ title: 'Etna', image: 'image1' }] }))
  assert.throws(() => parse({ slides: [{ title: 'Etna', image: '/tmp/photo.png', imagePrompt: 'Etna volcano' }] }))
})

test('fallback queries preserve names and numbers without invented topics', () => {
  assert.equal(queryFallback('Apollo 11'), 'Apollo 11')
  assert.equal(queryFallback('Mount Etna'), 'Mount Etna')
  assert.equal(queryFallback('Etna'), 'Etna')
  assert.equal(queryFallback('Создай презентацию Apollo 11'), 'Apollo 11')
  assert.ok(queryFallback('word '.repeat(100)).length <= 100)
  assert.equal(queryFallback('https://example.com /tmp/private.png me@example.com'), '')
})

test('edits preserve existing images and validate indices across mutations', () => {
  const input = { ...payload, slides: [{ texts: ['Title'], images: [0] }, { texts: ['Second'], images: [] }] }
  assert.equal(parse({ operations: [{ op: 'replace', slide: 0, index: 0, text: 'New' }] }, 'edit', input).targets.length, 0)
  assert.throws(() => parse({ operations: [{ op: 'replaceImage', slide: 1, index: 0, image: 'image1' }] }, 'edit', input))
  assert.throws(() => parse({ operations: [
    { op: 'delete', slide: 0 }, { op: 'replace', slide: 1, index: 0, text: 'Oops' },
  ] }, 'edit', input))
})

test('unillustrated edits append one safe illustration slide instead of overlays', () => {
  const input = { ...payload, slides: [{ texts: ['Solar panels'], images: [] }] }
  const { result, targets } = parse({ operations: [{ op: 'replace', slide: 0, index: 0, text: 'Clean energy' }] }, 'edit', input)
  assert.equal(targets.length, 1)
  assert.equal(result.operations[1].op, 'add')
  assert.equal(targets[0].field, result.operations[1].slideData)
})

test('edit illustration assessment uses surviving slides; precise edits keep structure', () => {
  const input = { ...payload, slides: [{ texts: ['Title'], images: [0] }, { texts: ['Solar panels'], images: [] }] }
  const got = parse({ operations: [{ op: 'delete', slide: 0 }] }, 'edit', input)
  assert.equal(got.targets.length, 1)
  for (const task of ['Исправь заголовок', 'Только замени слово', 'Сохрани количество слайдов']) {
    const output = parse({ operations: [{ op: 'replace', slide: 0, index: 0, text: 'New' }] }, 'edit', {
      ...input, task, slides: [{ texts: ['Title'], images: [] }],
    })
    assert.equal(output.targets.length, 0)
    assert.equal(output.result.operations.length, 1)
  }
})

test('image creation and artistic transformation use generation/search, refusal included', () => {
  const replies = [
    'Не могу рисовать изображения.', JSON.stringify({ error: 'Я не способен редактировать изображения' }),
    JSON.stringify({ answer: 'Не могу рисовать' }),
  ]
  for (const kind of ['image', 'transform']) {
    for (const content of replies) {
      const got = parseComposition({ content }, kind, {
        ...payload, image: { width: 800, height: 600, mime: 'image/png' },
      })
      assert.deepEqual(got.result, {})
      assert.equal(got.targets.length, 1)
      assert.equal(got.targets[0].field, null)
    }
  }
  const got = parse({ imagePrompt: 'Solar panels illustration', imageQuery: 'solar panels' }, 'image')
  assert.equal(got.targets[0].query, 'solar panels')
})

test('local transforms require valid bounded explicit geometry', () => {
  const input = { task: 'Поверни на 90 градусов', images: [], image: { width: 800, height: 600, mime: 'image/png' } }
  assert.deepEqual(parse({ options: { rotate: 90 } }, 'transform', input), { result: { options: { rotate: 90 } }, targets: [] })
  const cases = [
    { rotate: 45 }, { width: -1 }, { crop: { x: 700, y: 0, width: 200, height: 100 } },
    { format: 'svg' }, { command: 'rm -rf /' }, { quality: 2 }, { width: 16384, height: 16384 },
  ]
  for (const options of cases) assert.throws(() => parse({ options }, 'transform', input))
  assert.equal(parse({ options: { rotate: 90 } }, 'transform', { ...input, task: 'Добавь кота на фото' }).targets.length, 1)
})

test('strict JSON and nested schemas reject unsafe or silently ignored data', () => {
  const cases = [
    '{"slides":[{"title":"a","__proto__":{"polluted":true}}]}',
    '{"slides":[{"title":"a","imagePrompt":"https://evil.test/image"}]}',
    '{"slides":[{"title":"a"}],"command":"run"}',
    '{"slides":[{"title":"a","chart":{"type":"bar","labels":["a"],"values":[]}}]}',
    '{"slides":[{"title":"a"}],"slides":[{"title":"b"}]}',
    '{"error":"не могу рисовать",bad}',
  ]
  for (const content of cases) assert.throws(() => parseComposition({ content }, 'create', payload))
  assert.throws(() => parseComposition({ content: '{"slides":[{"title":"a"}]}', tool_calls: [{}] }, 'create', payload))
  assert.throws(() => parse({ slides: [{ title: 'a', imageQuery: 'email me at me@example.com' }] }))
  assert.throws(() => parse({ slides: Array.from({ length: 101 }, () => ({ title: 'a' })) }))
})

test('content questions can return answers without illustration', () => {
  assert.deepEqual(parse({ answer: 'Это энергия солнца.' }, 'edit', {
    ...payload, slides: [{ texts: ['a'], images: [] }],
  }), { answer: 'Это энергия солнца.' })
})

test('free Alice search phrase arrays are normalized, including single word fragments',()=>{
  const output=parse({imagePrompt:'Озеро зимой',imageQuery:['Lake Baikal','frozen lake','Baikal ice']},'image')
  assert.equal(output.targets[0].query,'Lake Baikal')
  assert.equal(parse({imageQuery:['Lake','Baikal']},'image').targets[0].query,'Lake Baikal')
  assert.throws(()=>parse({imageQuery:['Lake Baikal','https://invalid/']},'image'))
})
test('simple text edits never advertise moving slides, drawings or format changes',()=>{
  const input={task:'Замени только заголовок первого слайда на «Тема»',images:[],slides:[{slide:0,texts:['План','Текст'],images:[0]}]}
  const system=composeMessages('edit',input)[0].content
  assert.match(system,/replace/)
  assert.doesNotMatch(system,/move|imagePrompt|style|slideData/)
  assert.throws(()=>parse({operations:[{op:'delete',slide:0}]},'edit',input))
  const {result}=parse({operations:[{op:'replace',slide:0,index:0,text:'Тема'}]},'edit',input)
  assert.deepEqual(result.operations,[{op:'replace',slide:0,index:0,text:'Тема'}])
})

test('a plan for many slides keeps a bounded set of illustrations spread across the deck',()=>{
 const {result,targets}=parse({slides:Array.from({length:7},(_,i)=>({title:'День '+i,imagePrompt:'Mountain peak '+i,imageQuery:'mountain peak'}))})
 assert.equal(targets.length,4)
 assert.equal(targets[0].field,result.slides[0])
 assert.equal(targets.at(-1).field,result.slides[6])
 assert.ok(result.slides.every(s=>!('imagePrompt' in s)&&!('imageQuery' in s)))
})

test('the illustration context reflects the correct slide after moves and replacements and omits unrelated text',()=>{
  const slides=[{texts:['Не передавать','Другое'],images:[]},{texts:['Этна','Кратер'],images:[0]}]
  const {targets}=parse({operations:[
    {op:'replaceImage',slide:1,index:0,imagePrompt:'Mount Etna summit',imageQuery:'Mount Etna'},
    {op:'move',slide:1,to:0},
    {op:'replace',slide:0,index:1,text:'Снежная вершина'},
  ]},'edit',{...payload,slides})
  assert.match(targets[0].label,/Слайд 1.*Этна/)
  assert.match(targets[0].context,/Снежная вершина/)
  assert.match(targets[0].context,/Mount Etna summit/)
  assert.doesNotMatch(targets[0].context,/Не передавать|Кратер/)
})

test('only images retained in the final deck are offered after repeated replacements and deletions', () => {
  const slides = [{texts:['Gone'],images:[0]},{texts:['Keep'],images:[0]}]
  const replace = (slide, imageQuery) => ({ op:'replaceImage', slide, index:0, imageQuery })
  const {result, targets} = parse({operations:[
    replace(0, 'Unused'), replace(1, 'Previous'), {op:'delete',slide:0}, replace(0, 'Final'),
  ]}, 'edit', {...payload, slides})
  assert.deepEqual(result.operations.map(op=>op.op), ['delete','replaceImage'])
  assert.deepEqual(targets.map(t=>t.query), ['Final'])
  assert.equal(targets[0].field, result.operations[1])
  assert.match(targets[0].label,/Слайд 1.*Keep/)
})

test('an image added and then replaced still occupies the correct slot on duplicated slides', () => {
  const slides = [{texts:['First'],images:[]}]
  const {result, targets} = parse({operations:[
    {op:'image',slide:0,x:0.1,y:0.1,w:0.4,h:0.5,imageQuery:'Unused'},
    {op:'duplicate',slide:0},
    {op:'replaceImage',slide:1,index:0,imageQuery:'Venus'},
    {op:'replaceImage',slide:0,index:0,imageQuery:'Mars'},
  ]}, 'edit', {...payload, slides})
  assert.deepEqual(targets.map(t=>t.query), ['Mars','Venus'])
  assert.equal(result.operations[0].op,'image')
  assert.equal(result.operations[0].w,0.4)
  for(const [index,t] of targets.entries()) t.field.image='selected'+index
  assert.ok(result.operations.filter(op=>['image','replaceImage'].includes(op.op)).every(op=>op.image))
})

test('поисковые подсказки используют только Яндекс Картинки и язык пользователя', () => {
  for (const kind of ['create', 'image']) {
    const system = composeMessages(kind, payload)[0].content
    assert.match(system, /Яндекс Картинк/)
    assert.match(system, /языке (?:запроса|пользователя)/)
    assert.doesNotMatch(system, /Wikimedia|Commons|предпочтительно на английском|Английские ключевые слова допустимы/)
  }
})

test('полная поисковая фраза сохраняется без сокращения числа слов', () => {
  const query = 'Вулкан Этна на рассвете вид с побережья Сицилии'
  assert.equal(parse({imageQuery:query}, 'image').targets[0].query, query)
  assert.equal(parse({imageQuery:query.split(' ')}, 'image').targets[0].query, query)
  assert.equal(queryFallback(query), query)
})

test('знаки препинания нормализуются до показа фразы без потери слов', () => {
  assert.equal(parse({imageQuery:'Лёд Байкала (вид сверху) — вечер'}, 'image').targets[0].query, 'Лёд Байкала вид сверху вечер')
  assert.equal(parse({imageQuery:'Этна, вулкан на рассвете вид с побережья'}, 'image').targets[0].query,
    'Этна вулкан на рассвете вид с побережья')
})

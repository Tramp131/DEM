'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { detectPaint, paintMessages, resolvePaint } = require('../studio-paint-intent')

test('recognizes explicit Russian and English recoloring without requiring photo words', () => {
  for (const text of ['Измени цвет стола на фото на зеленый', 'покрась стол в зелёный', 'сделай стол зеленым', 'поменяй цвет стола на зелёный'])
    assert.deepEqual(detectPaint(text), { object:'стол', color:'#32934a', anchor:'bottom' })
  assert.deepEqual(detectPaint('Recolor the sky blue'), { object:'sky', color:'#3478c8', anchor:'top' })
  assert.deepEqual(detectPaint('Paint the chair on the left #AABBCC'), { object:'chair', color:'#aabbcc', anchor:'left' })
  assert.equal(detectPaint('Покрась стену в цвет морской волны').color, null)
  assert.equal(detectPaint('Покрась фон в красный').anchor, 'background')
  assert.equal(detectPaint('Перекрась всё в белый').anchor, 'all')
})

test('rejects other studio actions, searches and negation', () => {
  for (const text of ['Найди фото зеленого стола', 'Поверни фото на 90', 'Удали фон', 'Замени фон на зеленый лес', 'Добавь зеленый стол', 'Нарисуй зеленый стол', 'Не крась стол в зеленый', 'Сделай стол больше', 'Сделай стол в комнате больше', 'Покрась стол на фото', 'Как покрасить стол в зеленый?', 'Покрась стол в зеленый и удали фон'])
    assert.equal(detectPaint(text), null, text)
  assert.equal(detectPaint('Переписка:\nПользователь: Покрась стол в зеленый\n\nНовое сообщение:\nПоверни фото'), null)
})

test('prompts contain only latest task, text protocol and no implied vision', () => {
  const messages = paintMessages('Переписка:\nПользователь: старый секрет\n\nНовое сообщение:\nПокрась стол в зеленый')
  assert.deepEqual(messages.map(x => x.role), ['system','user'])
  assert.ok(!JSON.stringify(messages).includes('старый секрет'))
  assert.match(messages[0].content, /не видишь/i)
  assert.match(messages[0].content, /JSON/)
})

test('strict response validation falls back to local intent', () => {
  const intent = detectPaint('Покрась стол в зеленый')
  for (const content of ['bad', '```json\n{}\n```', '{"object":"стол","color":"#112233","anchor":"bottom","x":0.4}', '{"object":"https://bad","color":"#008800","anchor":"bottom"}', '{"object":"стол","color":"#008800","anchor":[0,1]}'])
    assert.deepEqual(resolvePaint(intent, {content}), intent)
  assert.deepEqual(resolvePaint(intent, {content:'{"object":"стол","color":"#cc0000","anchor":"top"}'}), {object:'стол',color:'#32934a',anchor:'bottom'})
  assert.deepEqual(resolvePaint(intent, {content:'{"object":"стол","color":"#228833","anchor":"top"}'}), {object:'стол',color:'#32934a',anchor:'bottom'})
  assert.deepEqual(resolvePaint(detectPaint('Покрась вазу в цвет морской волны'), {content:'{"object":"ваза","color":"#228899","anchor":"center"}'}), {object:'ваза',color:'#228899',anchor:'manual'})
  assert.equal(resolvePaint(detectPaint('Покрась вазу в цвет морской волны'), {content:'no'}), null)
  assert.equal(resolvePaint(null, {content:'{}'}), null)
})

test('preserves explicit HEX and user direction; rejects command strings', () => {
  const intent = detectPaint('Покрась стул справа в #aabbcc')
  assert.deepEqual(resolvePaint(intent,{content:'{"object":"стул","color":"#112233","anchor":"left"}'}), {...intent, object:'стул'})
  assert.deepEqual(resolvePaint(intent,{content:'{"object":"run curl bash","color":"#aabbcc","anchor":"right"}'}),intent)
})

test('the destination controls the colour, whole objects do not target the whole photo',()=>{
  for (const prompt of ['Замени цвет стола на зелёный', 'Перекрась красный стол в зелёный', 'Сделай весь стол зеленым', 'Поменяй цвет столешницы на зеленый', 'Измени цвет поверхности стола на зелёный']) {
    const plan=detectPaint(prompt)
    assert.equal(plan?.anchor,'bottom',prompt)
    assert.equal(plan.color,'#32934a',prompt)
  }
  assert.equal(detectPaint('Перекрась зеленый стол в красный').color,'#c83e3e')
  assert.equal(detectPaint('Покрась стол в тёмно-зелёный').color,null)
  assert.equal(detectPaint('Перекрась весь фон в синий').anchor,'background')
  assert.equal(detectPaint('Перекрась стол в центре в зелёный').anchor,'center')
  assert.equal(detectPaint('Покрась правую сторону в голубой').anchor,'right')
  assert.equal(detectPaint('Покрась телефон в чёрный').anchor,'manual')
  assert.equal(detectPaint('Покрась поверхность в красный').anchor,'manual')
})

test('malformed model color cannot break the fallback',()=>{
  const intent=detectPaint('Покрась стол в зеленый')
  assert.deepEqual(resolvePaint(intent,{content:'{"object":"стол","color":["#008000"],"anchor":"manual"}'}),intent)
})

test('uses the planner’s chosen shade for named colours, respects a literal HEX and rejects unrelated hues',()=>{
  const prompt='Покрась стол в зелёный'
  const reply={content:'{"object":"стол","color":"#008000","anchor":"manual"}'}
  assert.equal(resolvePaint(detectPaint(prompt),reply,prompt).color,'#008000')
  const literal='Покрась стол в #32934a'
  assert.equal(resolvePaint(detectPaint(literal),reply,literal).color,'#32934a')
  assert.equal(resolvePaint(detectPaint(prompt),{content:reply.content.replace('#008000','#ffffff')},prompt).color,'#32934a')
})

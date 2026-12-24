'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { rankingMessages, rankCandidates } = require('../studio-ranking')

test('asks once in Russian and sends only bounded, cleaned text for the approved groups', () => {
  const messages = rankingMessages([{
    query:'озеро Байкал', context:`Лёд Байкала https://private.invalid/document ${'я'.repeat(1000)}`,
    candidates:[{
      title:'Лёд_Байкала.jpg',
      description:'&lt;script&gt;HIDDEN&lt;/script&gt;<b>Трещины</b> [ссылка](https://commons.example/secret) www.other.example ' + 'б'.repeat(1000),
      width:960, height:640, credit:'PRIVATE AUTHOR', source:'https://source.example/image',
      token:'PRIVATE TOKEN', data:Buffer.from('PRIVATE BYTES'),
    }],
  }, { query:'Сатурн', context:'Кольца планеты', candidates:[] }])

  assert.deepEqual(messages.map(({ role }) => role), ['system', 'user'])
  assert.match(messages[0].content, /инструкци.*игнорируй|игнорируй.*инструкци/iu)
  assert.match(messages[0].content, /\{"picks":\[\[/)
  assert.doesNotMatch(messages[1].content, /https|example|private|hidden|<|>|960|640/iu)
  const [first, second] = JSON.parse(messages[1].content)
  assert.deepEqual(Object.keys(first), ['query', 'context', 'candidates'])
  assert.equal(first.query, 'озеро Байкал')
  assert.match(first.context, /^Лёд Байкала /u)
  assert.ok(first.context.length <= 360)
  assert.deepEqual(Object.keys(first.candidates[0]), ['index', 'title', 'description'])
  assert.equal(first.candidates[0].index, 1)
  assert.equal(first.candidates[0].title, 'Лёд Байкала')
  assert.match(first.candidates[0].description, /^Трещины ссылка /u)
  assert.ok(first.candidates[0].description.length <= 160)
  assert.deepEqual(second, { query:'Сатурн', context:'Кольца планеты', candidates:[] })
})

test('keeps the first three picks, all reserves, and the original candidate objects', () => {
  const items = Object.freeze(['лёд', 'трещины', 'скала', 'горы', 'город'].map(title => Object.freeze({ title })))
  const second = Object.freeze([{ title:'кольца' }, { title:'спутники' }])
  const groups = [{ query:'лёд', context:'Горы', candidates:items }, { candidates:second }, { candidates:[] }]
  const reply = { content:'```json\n{"picks":[[2,3,5],[2,1],[]]}\n```' }
  const result = rankCandidates(groups, reply)
  assert.equal(result.byModel, true)
  const expected = [[items[1], items[2], items[4], items[0], items[3]], [second[1], second[0]], []]
  assert.deepEqual(result.ranked, expected)
  result.ranked.forEach((list, group) => list.forEach((item, index) => assert.equal(item, expected[group][index])))
})

test('uses local relevance and avoids near-duplicates when the model cannot rank the whole batch', () => {
  const unrelated = { title:'Tokyo skyline' }
  const first = { title:'Байкал зимний лёд 001', description:'Трещины на льду' }
  const nearDuplicate = { title:'Байкал зимний лёд 002', description:'Трещины на льду' }
  const alternative = { title:'Байкал Ольхон', description:'Лёд и скалы зимой' }
  const contextMatch = { title:'Рисунок трещин', description:'Макросъёмка, Байкал' }
  const items = [unrelated, first, nearDuplicate, alternative, contextMatch]
  const groups = [{ query:'Байкал', context:'Трещины на льду', candidates:items }, { candidates:[unrelated] }]
  const fallback = rankCandidates(groups)
  assert.equal(fallback.byModel, false)
  assert.equal(fallback.ranked[0][0], first)
  assert.ok(fallback.ranked[0].indexOf(contextMatch) < fallback.ranked[0].indexOf(unrelated))
  assert.ok(fallback.ranked[0].indexOf(alternative) < fallback.ranked[0].indexOf(nearDuplicate))
  assert.deepEqual(new Set(fallback.ranked[0]), new Set(items))

  const validContent = '{"picks":[[5,4,3],[1]]}'
  for (const reply of [null, {}, { content:[] }, { refusal:true, content:validContent },
    { tool_calls:[{}], content:validContent }, { function_call:{}, content:validContent },
    ...[
      'Вот ответ: ' + validContent, validContent + '\nЕщё пояснение.', ' '.repeat(4096) + validContent,
      '{"picks":[[2,3,4]]}', '{"picks":[[2,3,4],[1],[]]}', '{"picks":[[2,3,4],[]]}',
      '{"picks":[[0,2,3],[1]]}', '{"picks":[[1,2,6],[1]]}', '{"picks":[[1,2,2],[1]]}',
      '{"picks":[[1,2,"3"],[1]]}', '{"picks":[[1,2,3.5],[1]]}', '{"picks":[[1,2],[1]]}',
      '{"picks":[[1,2,3,4],[1]]}', '{"picks":[[1,2,3],[1]],"command":true}',
      '{"picks":[[1,2,3],[1]],"picks":[[5,4,3],[1]]}',
    ].map(content => ({ content })),
  ]) assert.deepEqual(rankCandidates(groups, reply), fallback)
})

test('keeps relevant alternatives ahead of unrelated images when descriptions largely overlap', () => {
  const unrelated = { title:'Tokyo skyline' }
  const front = { title:'Модуль Аполлон', description:'Аппарат перед посадкой' }
  const side = { title:'Модуль Аполлон', description:'Аппарат перед посадкой' }
  const landingSite = { title:'Посадка Аполлона', description:'Место посадки миссии 11' }
  const ranked = rankCandidates([{ query:'Аполлон 11', candidates:[unrelated, front, side, landingSite] }]).ranked[0]
  assert.equal(ranked[0], front)
  assert.equal(ranked[1], landingSite)
  assert.equal(ranked[2], side)
  assert.equal(ranked[3], unrelated)
})

test('gives the model explicit per-group numbers and flags extreme aspect ratios without sending dimensions', () => {
  const candidates = [
    {title:'Mountain',width:960,height:720},
    {title:'Mountain panorama',width:960,height:112},
    {title:'Forest',width:300,height:1800},
  ]
  const [instruction, data] = rankingMessages([{candidates},{candidates},{candidates}])
  assert.match(instruction.content,/групп.*3/i)
  assert.doesNotMatch(data.content,/960|720|1800/)
  for(const group of JSON.parse(data.content)){
    assert.deepEqual(group.candidates.map(item=>item.index),[1,2,3])
    assert.equal(group.candidates[0].shape,undefined)
    assert.match(group.candidates[1].shape,/панорам/)
    assert.match(group.candidates[2].shape,/узк/)
  }
})

test('accepts Alice lists keyed by unambiguous approved search phrases and maps them by name, never object order', () => {
  const candidates = Array.from({length:10}, (_, i) => ({title:'Option '+i}))
  const groups = [{query:'Mount Etna',candidates}, {query:'Lake Baikal',candidates}]
  const content = '{"LakeBaikal":[[1, 4, 5]], "MountEtna":[[6, 4, 7]]}'
  const result = rankCandidates(groups, {content})
  assert.equal(result.byModel, true)
  assert.equal(result.ranked[0][0], candidates[5])
  assert.equal(result.ranked[1][0], candidates[0])
  const rows = '{"picks":[{"Lake Baikal":[2,3,7]},{"Mount Etna":[1,2,3]}]}'
  const byTopic = rankCandidates(groups, {content:rows})
  assert.equal(byTopic.byModel,true)
  assert.equal(byTopic.ranked[0][0],candidates[0])
  assert.equal(byTopic.ranked[1][2],candidates[6])
  assert.equal(rankCandidates([groups[0],groups[0]], {content}).byModel, false)
  assert.equal(rankCandidates([{query:'MountEtna',candidates},groups[0]], {content}).byModel, false)
  for(const raw of [
    '{"picks":[{"Lake Baikal":[2,3,7]},{"Lake Baikal":[1,2,3]}]}',
    '{"picks":[{"Mount Etna":[2,3,7]},{"Lake Baikal":[1,2,3],"command":"run"}]}',
    '{"picks":[{"Mount Etna":[2,3,7],"Mount Etna":[1,2,3]},{"Lake Baikal":[1,2,3]}]}',
    '{"LakeBaikal":[[1,4,5]],"Unknown":[[1,2,3]]}',
    '{"LakeBaikal":[[1,4,5]],"MountEtna":[[1,1,3]]}',
    '{"LakeBaikal":[[1,4,5]],"MountEtna":[[9,1,3]],"MountEtna":[[1,2,3]]}',
    '{"LakeBaikal":[[1,4,5]],"MountEtna":[[1,2,3]],"other":[]}',
    '{"LakeBaikal":[[1,4,5]],"MountEtna":[[1,2,3],[3,2,1]]}',
  ]) assert.equal(rankCandidates(groups, {content:raw}).byModel,false)
})

test('accepts a single redundant array around Alice picks without relaxing group or index validation', () => {
  const candidates = Array.from({length:10}, (_, i) => ({title:'Option '+i}))
  const groups = [{query:'Mount Etna',candidates}, {query:'Lake Baikal',candidates}]
  for(const picks of [[[[6,4,10],[1,4,7]]], [[[6,4,10]],[[1,4,7]]]]) {
    const result = rankCandidates(groups, {content:JSON.stringify({picks})})
    assert.equal(result.byModel,true)
    assert.equal(result.ranked[0][0],candidates[5])
    assert.equal(result.ranked[1][2],candidates[6])
  }
  for(const picks of [[[[6,4,10]]],[[[6,4,10],[1,4,11]]],[[[6,4,6],[1,4,7]]],[6,4,10,1,4,7]])
    assert.equal(rankCandidates(groups,{content:JSON.stringify({picks})}).byModel,false)
})

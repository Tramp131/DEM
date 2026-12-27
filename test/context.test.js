'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { fit, estimate, limitFor } = require('../context')
const ws = require('../workspace')

const system = { role: 'system', content: 'S' }
const user = (content) => ({ role: 'user', content })
const callMessage = (id) => ({ role: 'assistant', content: '',
  tool_calls: [{ id, function: { name: 'run_command', arguments: '{}' } }] })
const resultMessage = (id, content) => ({ role: 'tool', tool_call_id: id, content })

test('a small dialogue is passed through unchanged', () => {
  const messages = [system, user('привет')]
  assert.equal(fit(messages, [], 8000).messages, messages)
})

test('old results are shortened first and originals stay intact', () => {
  const long = 'a'.repeat(9000)
  const messages = [system, user('задача'),
    ...['1', '2', '3'].flatMap((id) => [callMessage(id), resultMessage(id, long)])]
  const out = fit(messages, [], 12000)
  assert.ok(out.trimmed && out.fits)
  const results = out.messages.filter((m) => m.role === 'tool')
  assert.ok(results[0].content.length <= 1500)
  assert.equal(results[2].content, long)
  assert.equal(messages[3].content, long)
})

test('whole old turns are dropped and every result keeps its call', () => {
  const messages = [system]
  for (let i = 0; i < 20; i++)
    messages.push(user('ход ' + i + ' ' + 'б'.repeat(2000)), callMessage('c' + i), resultMessage('c' + i, 'ok'))
  messages.push(user('последний'))
  const out = fit(messages, [], 8000)
  assert.ok(out.fits)
  assert.ok(estimate(out.messages) < 8000)
  assert.equal(out.messages.at(-1).content, 'последний')
  assert.match(out.messages[0].content, /опущены/)
  assert.equal(out.messages[1].role, 'user')
})

test('a request that cannot fit is reported', () => {
  assert.equal(fit([system, user('x'.repeat(100000))], [], 4096).fits, false)
  assert.equal(limitFor({ type: 'ollama', contextLength: 8192 }), 8192)
  assert.equal(limitFor({ type: 'openai' }), 128000)
})

function project(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dem-tools-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const run = (name, args, seen = new Map(), approve = () => true) =>
    ws.execute(dir, { function: { name, arguments: args } }, seen, approve)
  return { dir, run }
}

test('large files are read in parts and cannot be rewritten whole', async (t) => {
  const { dir, run } = project(t)
  const value = 'x'.repeat(30000) + 'TAIL'
  fs.writeFileSync(path.join(dir, 'big.txt'), value)
  const seen = new Map()
  const first = await run('read_file', { path: 'big.txt' }, seen)
  assert.match(first, /offset: 24000/)
  assert.match(await run('read_file', { path: 'big.txt', offset: 24000 }, seen), /TAIL\n\[Конец файла\]$/)
  await assert.rejects(run('write_file', { path: 'big.txt', content: 'lost' }, seen), /edit_file/)
  await run('edit_file', { path: 'big.txt', old_text: 'TAIL', new_text: '$& END' }, seen)
  assert.equal(fs.readFileSync(path.join(dir, 'big.txt'), 'utf8'), 'x'.repeat(30000) + '$& END')
})

test('edit needs a prior read, a unique fragment and approval', async (t) => {
  const { dir, run } = project(t)
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, 'one two two')
  const edit = { path: 'a.txt', old_text: 'one', new_text: '1' }
  await assert.rejects(run('edit_file', edit), /прочитай/)
  const seen = new Map()
  await run('read_file', { path: 'a.txt' }, seen)
  await assert.rejects(run('edit_file', { ...edit, old_text: 'two' }, seen), /несколько раз/)
  await assert.rejects(run('edit_file', { ...edit, old_text: 'нет' }, seen), /не найден/)
  assert.match(await run('edit_file', edit, seen, () => false), /отклонена/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'one two two')
})

test('search finds lines and skips protected files and links', async (t) => {
  const { dir, run } = project(t)
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const Needle = 1\n')
  fs.writeFileSync(path.join(dir, '.env'), 'needle=secret')
  fs.writeFileSync(path.join(dir, 'key.pem'), 'needle')
  if (process.platform !== 'win32') fs.symlinkSync(os.tmpdir(), path.join(dir, 'link'))
  assert.equal(await run('search_files', { query: 'needle' }), 'src/a.js:1: const Needle = 1')
  await assert.rejects(run('search_files', { query: 'x', path: '../' }), /путь/)
})

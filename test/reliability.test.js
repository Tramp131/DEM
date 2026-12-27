'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const api = require('../provider')
const net = require('../net')
const store = require('../store')
const computer = require('../computer')
const { createHistory } = require('../history')
const { terminal } = require('../terminal')

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-reliability-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function server(t, handler) {
  const s = http.createServer((q, r) => {
    q.resume()
    q.on('end', () => handler(q, r))
  })
  await new Promise((done) => s.listen(0, '127.0.0.1', done))
  t.after(() => {
    s.closeAllConnections()
    s.close()
  })
  return { type: 'ollama', url: 'http://127.0.0.1:' + s.address().port, model: 'm' }
}
function quick(t, values) {
  const before = { ...net.settings }
  Object.assign(net.settings, values)
  t.after(() => Object.assign(net.settings, before))
}
const ask = (p, emit = () => {}) =>
  api.chat(p, [{ role: 'user', content: 'x' }], null, AbortSignal.timeout(5000), emit)
const final = JSON.stringify({ done: true, message: { content: 'готово' } }) + '\n'

test('a busy server is retried and the reply arrives once', async (t) => {
  quick(t, { delays: [0, 0] })
  let calls = 0
  const p = await server(t, (q, res) => {
    if (++calls < 3) return res.writeHead(503).end('{}')
    res.end(final)
  })
  assert.equal((await ask(p)).content, 'готово')
  assert.equal(calls, 3)
})

test('ordinary errors and a stream cut after its start are never retried', async (t) => {
  quick(t, { delays: [0, 0] })
  let calls = 0
  let cut = false
  const p = await server(t, (q, res) => {
    calls++
    if (!cut) return res.writeHead(500).end('{}')
    res.writeHead(200)
    res.write(JSON.stringify({ message: { content: 'часть' } }) + '\n')
    setTimeout(() => res.destroy(), 20)
  })
  await assert.rejects(ask(p), /HTTP 500/)
  cut = true
  await assert.rejects(ask(p), /Соединение прервано до конца ответа/)
  assert.equal(calls, 2)
})

test('a silent stream ends with a readable idle timeout', async (t) => {
  quick(t, { firstChunk: 100, nextChunk: 100 })
  let closed
  const disconnected = new Promise((done) => (closed = done))
  const p = await server(t, (q, res) => {
    res.on('close', closed)
    res.writeHead(200)
    res.write(JSON.stringify({ message: { content: 'часть' } }) + '\n')
  })
  await assert.rejects(ask(p), /перестала отвечать/)
  // Соединение закрывает сам клиент, а не общий таймаут запроса.
  const started = Date.now()
  await disconnected
  assert.ok(Date.now() - started < 1000)
})

test('Ollama receives the configured context size', async (t) => {
  let body = ''
  const s = http.createServer((q, res) => {
    q.on('data', (d) => (body += d))
    q.on('end', () => res.end(final))
  })
  await new Promise((done) => s.listen(0, '127.0.0.1', done))
  t.after(() => s.close())
  await ask({ type: 'ollama', url: 'http://127.0.0.1:' + s.address().port, model: 'm', contextLength: 16384 })
  assert.deepEqual(JSON.parse(body).options, { num_ctx: 16384 })
})

test('model output keeps the end of a long log, including past the terminal limit', async () => {
  const term = terminal({
    emit() {},
    ask: () => true,
    execute: async () => ({ code: 1, output: 'start\n' + 'line\n'.repeat(5000) + 'ERROR: cause' }),
  })
  const { share } = await term.request({ command: 'x', cwd: os.tmpdir(), server: 's' })
  assert.match(share, /^start/)
  assert.match(share, /ERROR: cause$/)
  assert.ok(share.length <= 16000)
})

test('a real process keeps the tail of very long output', { skip: process.platform === 'win32' }, async () => {
  const { run } = require('../terminal')
  let shown = ''
  const r = await run(
    "awk 'BEGIN{for(i=0;i<40000;i++)print \"0123456789\"; print \"THE-END\"}'",
    os.tmpdir(), new AbortController().signal, (text) => (shown += text))
  assert.match(r.output, /THE-END\s*$/)
  assert.doesNotMatch(shown, /THE-END/)
})

test('hardware and comparison questions are not treated as tasks for this computer', () => {
  for (const q of [
    'Сколько оперативной памяти нужно для Llama 70B?',
    'Какой процессор лучше купить для игр?',
    'Покажи отличия Windows и Linux',
    'Проверь текст: компьютер стоит на столе',
  ]) assert.equal(computer.localTask(q), null, q)
  for (const q of [
    'Сколько оперативной памяти на моем компьютере?',
    'Какой процессор на этом ПК?',
    'Какая версия PowerShell установлена?',
    'Покажи мой локальный IP',
    'Проверь скорость интернета',
    '/run покажи отличия Windows и Linux',
  ]) assert.ok(computer.localTask(q), q)
})

test('damaged settings are restored from the backup and the damaged copy is kept', (t) => {
  const file = path.join(temporary(t), 'servers.json')
  store.save(file, [{ id: 'a' }])
  fs.writeFileSync(file, '')
  const warnings = []
  assert.deepEqual(store.load(file, [], (x) => warnings.push(x)), [{ id: 'a' }])
  assert.equal(warnings.length, 1)
  assert.ok(fs.readdirSync(path.dirname(file)).some((n) => n.includes('.damaged-')))
  store.save(file, [])
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), '[]')
})

const chats = () => ({
  chats: ['a', 'b'].map((id) => ({ id, title: id, messages: [{ role: 'user', text: 'text-' + id }] })),
})

test('one damaged message file no longer blocks the rest of the history', async (t) => {
  const dir = temporary(t)
  await createHistory(dir).save(chats())
  const data = path.join(dir, 'history-data')
  const broken = fs.readdirSync(data).find((n) =>
    fs.readFileSync(path.join(data, n), 'utf8').includes('text-a'))
  fs.writeFileSync(path.join(data, broken), '')
  const history = createHistory(dir)
  const value = await history.load()
  assert.match(value.chats[0].messages[0].text, /повреждён/)
  assert.equal(value.chats[1].messages[0].text, 'text-b')
  assert.match(history.takeWarning(), /не прочитана/)
  assert.ok(fs.readdirSync(data).some((n) => n.includes('.damaged-')))
  assert.deepEqual(await createHistory(dir).load(), value)
})

test('damaged journal or checkpoint keeps a copy and opens what is readable', async (t) => {
  for (const name of ['history-index.json', 'history.json']) {
    const dir = temporary(t)
    const first = createHistory(dir)
    await first.save(chats())
    await first.flush()
    await first.save({ chats: [...chats().chats, { id: 'c', title: 'c', messages: [] }] })
    fs.writeFileSync(path.join(dir, name), '{')
    const history = createHistory(dir)
    const value = await history.load()
    assert.ok(value.chats.length >= 2, name)
    assert.ok(history.takeWarning(), name)
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith(name + '.damaged-')), name)
  }
})

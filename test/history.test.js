const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHistory } = require('../history')
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-history-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, file: path.join(dir, 'history.json'), store: createHistory(dir) }
}
const state = () => ({ current: 'one', memory: 'note', chats: [
  { id: 'one', title: 'First', roleId: 'helper', messages: [{ role: 'user', text: 'first message' }] },
  { id: 'two', title: 'Second', messages: [{ role: 'assistant', text: 'second message' }] },
] })
const metadata = (value) => ({ ...value, chats: value.chats.map(({ messages, ...chat }) => chat) })
function diskFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    return entry.isDirectory() ? diskFiles(file) : [file]
  })
}
test('loads legacy history and migrates without losing omitted messages or metadata', async (t) => {
  const { dir, file, store } = fixture(t)
  const original = state()
  fs.writeFileSync(file, JSON.stringify(original))
  assert.deepEqual(await store.load(), original)
  const changed = metadata(original)
  changed.chats[0].roleId = 'developer'
  await store.save(changed)
  const expected = state()
  expected.chats[0].roleId = 'developer'
  assert.deepEqual(await createHistory(dir).load(), expected)
  await store.flush()
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).chats, expected.chats)
  assert.deepEqual(await createHistory(dir).load(), expected)
})
test('small saves leave the full checkpoint and unchanged message records untouched', async (t) => {
  const { dir, file, store } = fixture(t)
  const original = state()
  original.chats[1].messages[0].text = 'large archive ' + 'x'.repeat(100000)
  fs.writeFileSync(file, JSON.stringify(original))
  await store.load()
  const changed = metadata(original)
  changed.chats[0].messages = [{ role: 'user', text: 'updated' }]
  await store.save(changed)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original)
  const records = diskFiles(dir).filter((name) => name !== file)
  assert.ok(records.length > 0)
  assert.ok(records.reduce((sum, name) => sum + fs.statSync(name).size, 0) < 10000)
  const epoch = new Date('2000-01-01T00:00:00Z')
  for (const name of records) fs.utimesSync(name, epoch, epoch)
  const snapshot = records.map((name) => ({ name, text: fs.readFileSync(name, 'utf8') }))
  const next = metadata(changed)
  next.memory = 'changed setting'
  await store.save(next)
  for (const { name, text } of snapshot) {
    if (text.includes('updated')) {
      assert.equal(fs.readFileSync(name, 'utf8'), text)
      assert.equal(fs.statSync(name).mtimeMs, epoch.getTime())
    }
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original)
  const restored = await createHistory(dir).load()
  assert.equal(restored.chats[0].messages[0].text, 'updated')
  assert.equal(restored.chats[1].messages[0].text, original.chats[1].messages[0].text)
  assert.equal(restored.memory, 'changed setting')
})
test('queues concurrent saves in call order and captures caller data before mutation', async (t) => {
  const { dir, store } = fixture(t)
  const initial = state()
  const first = store.save(initial)
  initial.chats[0].messages[0].text = 'mutated after save'
  const second = metadata(initial)
  second.current = 'two'
  const next = store.save(second)
  const third = metadata(second)
  third.chats[1].messages = [{ role: 'user', text: 'third save' }]
  await Promise.all([first, next, store.save(third)])
  const restored = await createHistory(dir).load()
  assert.equal(restored.current, 'two')
  assert.equal(restored.chats[0].messages[0].text, 'first message')
  assert.equal(restored.chats[1].messages[0].text, 'third save')
})
test('flush writes a compatible checkpoint once and clean flush does not rewrite it', async (t) => {
  const { dir, file, store } = fixture(t)
  assert.equal(await store.load(), null)
  await store.save(state())
  assert.deepEqual(await createHistory(dir).load(), state())
  await store.flush()
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).chats, state().chats)
  assert.deepEqual(diskFiles(dir), [file])
  const epoch = new Date('2000-01-01T00:00:00Z')
  fs.utimesSync(file, epoch, epoch)
  await store.flush()
  await store.save(metadata(state()))
  await store.flush()
  assert.equal(fs.statSync(file).mtimeMs, epoch.getTime())
})
test('deletion removes deleted content from every stored file and stale journals cannot resurrect it', async (t) => {
  const { dir, file, store } = fixture(t)
  await store.save(state())
  const indexFile = path.join(dir, 'history-index.json')
  const staleIndex = fs.readFileSync(indexFile, 'utf8')
  const next = metadata(state())
  next.chats = next.chats.slice(1)
  next.current = 'two'
  await store.save(next)
  for (const name of diskFiles(dir)) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), /first message/)
  assert.equal(JSON.parse(fs.readFileSync(file)).chats.length, 1)
  fs.writeFileSync(indexFile, staleIndex)
  const restored = await createHistory(dir).load()
  assert.deepEqual(restored.chats.map((chat) => chat.id), ['two'])
})
test('failed journal commit preserves the last acknowledged state and the queue can recover', async (t) => {
  const { dir, store } = fixture(t)
  await store.save(state())
  const next = metadata(state())
  next.chats[0].messages = [{ role: 'user', text: 'must not commit' }]
  const rename = fs.promises.rename
  const mock = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === path.join(dir, 'history-index.json')) throw Error('disk failure')
    return rename(from, to)
  })
  await assert.rejects(store.save(next), /disk failure/)
  mock.mock.restore()
  assert.deepEqual(await createHistory(dir).load(), state())
  await store.save({ ...metadata(state()), memory: 'after failure' })
  const restored = await createHistory(dir).load()
  assert.equal(restored.memory, 'after failure')
  assert.equal(restored.chats[0].messages[0].text, 'first message')
})
test('failed checkpoint leaves recoverable journal data and flush can be retried', async (t) => {
  const { dir, file, store } = fixture(t)
  await store.save(state())
  const rename = fs.promises.rename
  const mock = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === file) throw Error('checkpoint failure')
    return rename(from, to)
  })
  await assert.rejects(store.flush(), /checkpoint failure/)
  mock.mock.restore()
  assert.deepEqual(await createHistory(dir).load(), state())
  await store.flush()
  assert.deepEqual(await createHistory(dir).load(), state())
})
test('chat ids are data, private files use restrictive permissions, and missing new messages reject', async (t) => {
  const { dir, store } = fixture(t)
  const value = state()
  value.chats[0].id = '../../outside'
  value.chats[1].id = '__proto__'
  await store.save(value)
  assert.deepEqual(await createHistory(dir).load(), value)
  for (const name of diskFiles(dir)) {
    assert.ok(!path.basename(name).includes('outside'))
    if (process.platform !== 'win32') assert.equal(fs.statSync(name).mode & 0o777, 0o600)
  }
  await assert.rejects(store.save({ chats: [{ id: 'missing' }] }))
  assert.deepEqual(await createHistory(dir).load(), value)
})

test('partial message-file failure leaves the acknowledged history recoverable without leftovers', async (t) => {
  const { dir, store } = fixture(t)
  await store.save(state())
  const before = diskFiles(dir).sort()
  const open = fs.promises.open
  const mock = t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args)
    if (args[0].includes('history-data') && args[1] === 'wx') {
      const write = handle.writeFile.bind(handle)
      t.mock.method(handle, 'writeFile', async (text, options) => {
        await write(text.slice(0, 5), options)
        throw Error('partial write')
      })
    }
    return handle
  })
  const next = metadata(state())
  next.chats[0].messages = [{ text: 'failed replacement' }]
  await assert.rejects(store.save(next), /partial write/)
  mock.mock.restore()
  assert.deepEqual(diskFiles(dir).sort(), before)
  assert.deepEqual(await createHistory(dir).load(), state())
})
test('failed deletion cleanup can be retried without resurrecting deleted messages', async (t) => {
  const { dir, store } = fixture(t)
  await store.save(state())
  const rm = fs.promises.rm
  const mock = t.mock.method(fs.promises, 'rm', async (file, options) => {
    if (file.includes('history-data') && file.endsWith('.json')) throw Error('cleanup failure')
    return rm(file, options)
  })
  const next = { ...metadata(state()), chats: [] }
  await assert.rejects(store.save(next), /cleanup failure/)
  mock.mock.restore()
  await store.flush()
  assert.deepEqual((await createHistory(dir).load()).chats, [])
  for (const name of diskFiles(dir)) assert.doesNotMatch(fs.readFileSync(name, 'utf8'), /first message|second message/)
})
test('an invalid journal is reported and preserved instead of silently discarding recent history', async (t) => {
  const { dir } = fixture(t)
  const file = path.join(dir, 'history-index.json')
  const invalid = '{"version":1,"refs":[]}'
  fs.writeFileSync(file, invalid)
  await assert.rejects(createHistory(dir).load(), /индекс|истории/)
  assert.equal(fs.readFileSync(file, 'utf8'), invalid)
})

test('incremental saves do not require listing the profile or all message files', async (t) => {
  const { dir, store } = fixture(t)
  await store.save(state())
  const readdir = fs.promises.readdir
  const mock = t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    if (folder === dir || folder === path.join(dir, 'history-data')) throw Error('directory scan forbidden')
    return readdir(folder, options)
  })
  const next = metadata(state())
  next.chats[0].messages = [{ text: 'incremental' }]
  await store.save(next)
  await store.save({ ...metadata(next), memory: 'metadata only' })
  mock.mock.restore()
  assert.equal((await createHistory(dir).load()).chats[0].messages[0].text, 'incremental')
})
test('incremental cleanup failure reports the error while preserving the committed update for retry', async (t) => {
  const { dir, store } = fixture(t)
  await store.save(state())
  const rm = fs.promises.rm
  const mock = t.mock.method(fs.promises, 'rm', async (file, options) => {
    if (file.includes('history-data') && file.endsWith('.json')) throw Error('record cleanup failure')
    return rm(file, options)
  })
  const next = metadata(state())
  next.chats[0].messages = [{ text: 'committed before cleanup failure' }]
  await assert.rejects(store.save(next), /record cleanup failure/)
  mock.mock.restore()
  await store.save(metadata(next))
  const restored = await createHistory(dir).load()
  assert.equal(restored.chats[0].messages[0].text, 'committed before cleanup failure')
})

test('legacy full-state migration is a no-op until actual changes and flush waits for queued saves', async (t) => {
  const { dir, file, store } = fixture(t)
  const original = JSON.stringify(state())
  fs.writeFileSync(file, original)
  await store.save(state())
  await store.flush()
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(diskFiles(dir), [file])
  const next = metadata(state())
  next.chats[0].messages = [{ text: 'queued at shutdown' }]
  const saved = store.save(next)
  const flushed = store.flush()
  await Promise.all([saved, flushed])
  assert.equal(JSON.parse(fs.readFileSync(file)).chats[0].messages[0].text, 'queued at shutdown')
  assert.deepEqual(diskFiles(dir), [file])
})

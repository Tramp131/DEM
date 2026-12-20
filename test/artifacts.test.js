'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createLibrary, exportCopy, readLocal } = require('../artifacts')

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dem-library-')))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const open = () => createLibrary(root, { image: {
    extensions: ['png'], maxBytes: 32, inspect: async bytes => {
      if (bytes[0] !== 1) throw Error('bad signature')
      return { mime: 'image/png', width: 10, height: 20 }
    },
  } }, { maxStorage: 40 })
  return { root, open, lib: open() }
}
test('library persists only opaque validated copies with immutable versions', async t => {
  const { open, lib } = fixture(t)
  const input = Buffer.from([1, 23])
  const first = await lib.put('photo.png', input)
  const second = await lib.put('result.png', Buffer.from([1, 42]), first.id)
  assert.equal(first.kind, 'image')
  assert.equal(second.parentId, first.id)
  assert.equal((await open().list()).length, 2)
  assert.deepEqual((await open().get(first.id)).data, input)
  await lib.forget(first.id)
  assert.deepEqual((await open().list()).map(x=>x.id), [second.id])
  await assert.rejects(lib.get(first.id))
  assert.equal((await lib.get(second.id)).data[1], 42)
})
test('library rejects unsupported, malformed, oversized and forged inputs', async t => {
  const { lib } = fixture(t)
  await assert.rejects(lib.put('x.png', Buffer.alloc(20)), /signature/)
  await assert.rejects(lib.put('file.pptm', Buffer.from([1])))
  await assert.rejects(lib.put('x.png', Buffer.alloc(33, 1)))
  await assert.rejects(lib.get('../servers.json'))
  await assert.rejects(lib.forget('..'))
  await lib.put('x.png', Buffer.alloc(31, 1))
  await assert.rejects(lib.put('x.png', Buffer.alloc(12, 1)), /места|лимит/i)
  assert.equal((await lib.list()).length, 1)
})
test('export is atomic, keeps a backup and does not silently overwrite changes', async t => {
  const { root } = fixture(t)
  const file = path.join(root, 'saved.png')
  await exportCopy(file, Buffer.from('original'), 'png')
  await assert.rejects(exportCopy(file, Buffer.from('bad'), 'pptx'))
  assert.equal(await exportCopy(file, Buffer.from('bad'), 'png', async () => false), false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  await assert.rejects(exportCopy(file, Buffer.from('bad'), 'png', async () => {
    fs.writeFileSync(file, 'external change')
    return true
  }))
  assert.equal(fs.readFileSync(file, 'utf8'), 'external change')
  assert.equal(await exportCopy(file, Buffer.from('result'), 'png', async () => true), true)
  const backups = fs.readdirSync(root).filter(x=>x.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(root,backups[0]), 'utf8'), 'external change')
  assert.equal(fs.readFileSync(file,'utf8'), 'result')
})
test('local read enforces size prior to allocation, rejects links on read and overwrite', async t => {
  const { root } = fixture(t)
  const file = path.join(root, 'saved.png'), link = path.join(root, 'link.png')
  fs.writeFileSync(file, 'original')
  await assert.rejects(readLocal(file, 3))
  assert.equal((await readLocal(file, 10)).toString(), 'original')
  fs.linkSync(file, link)
  await assert.rejects(readLocal(link, 100))
  await assert.rejects(exportCopy(link, Buffer.from('bad'), 'png', async () => true))
  assert.equal(fs.readFileSync(file,'utf8'), 'original')
})

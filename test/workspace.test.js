const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const ws = require('../workspace')
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dem-workspace-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const seen = new Map()
  const call = (name, args, approve = () => true) => ws.execute(root, { function: { name, arguments: args } }, seen, approve)
  return { root, call }
}
test('partial write failure leaves the original intact and removes temporary files', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'one.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'one.txt' })
  const write = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (target, data, options) => {
    write(target, String(data).slice(0, 2), options)
    throw Object.assign(Error('disk full'), { code: 'ENOSPC' })
  })
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'replacement' }), /disk full/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  assert.ok(fs.readdirSync(root).every((name) => name === 'one.txt' || name.endsWith('.bak')))
})
test('successful replacement preserves permissions and an exclusive complete backup', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'one.txt')
  fs.writeFileSync(file, 'original', { mode: 0o640 })
  const mode = fs.statSync(file).mode & 0o777
  await call('read_file', { path: 'one.txt' })
  await call('write_file', { path: 'one.txt', content: 'replacement' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement')
  assert.equal(fs.statSync(file).mode & 0o777, mode)
  const backups = fs.readdirSync(root).filter((name) => name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(root, backups[0]), 'utf8'), 'original')
})
test('new file appearing during approval is never replaced', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'new.txt')
  await assert.rejects(call('write_file', { path: 'new.txt', content: 'proposal' }, () => {
    fs.writeFileSync(file, 'external')
    return true
  }))
  assert.equal(fs.readFileSync(file, 'utf8'), 'external')
})
test('replacement rejects a changed file or a link introduced during approval', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'one.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'one.txt' })
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'proposal' }, () => {
    fs.writeFileSync(file, 'external')
    return true
  }))
  assert.equal(fs.readFileSync(file, 'utf8'), 'external')
  if (process.platform === 'win32') return
  await call('read_file', { path: 'one.txt' })
  fs.writeFileSync(path.join(root, 'target.txt'), 'target')
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'proposal' }, () => {
    fs.unlinkSync(file)
    fs.symlinkSync('target.txt', file)
    return true
  }))
  assert.equal(fs.readFileSync(path.join(root, 'target.txt'), 'utf8'), 'target')
})
test('paginated listing reaches files after 400 directories and signals continuation to the model', async (t) => {
  const { root, call } = fixture(t)
  for (let i = 0; i < 400; i++) fs.mkdirSync(path.join(root, 'dir' + String(i).padStart(3, '0')))
  fs.writeFileSync(path.join(root, 'last.txt'), 'last')
  const first = await ws.listPage(root, '.')
  assert.equal(first.items.length, 400)
  assert.equal(first.nextOffset, 400)
  const last = await ws.listPage(root, '.', first.nextOffset)
  assert.deepEqual(last, { items: [{ dir: false, name: 'last.txt', path: 'last.txt' }], nextOffset: null })
  assert.match(await call('list_files', { path: '.' }), /offset.{0,20}400/i)
  assert.match(await call('list_files', { path: '.', offset: 400 }), /last\.txt/)
  for (const offset of [-1, 0.5, '400', Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(ws.listPage(root, '.', offset))
})

test('failed atomic replacement leaves the original and a complete backup', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'one.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'one.txt' })
  t.mock.method(fs, 'renameSync', () => { throw Error('replace failed') })
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'replacement' }), /replace failed/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  const names = fs.readdirSync(root)
  assert.equal(names.length, 2)
  assert.equal(fs.readFileSync(path.join(root, names.find((name) => name.endsWith('.bak'))), 'utf8'), 'original')
})
test('a new file appearing at installation cannot be overwritten', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'new.txt')
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (source, target) => {
    fs.writeFileSync(target, 'external', { flag: 'wx' })
    return link(source, target)
  })
  await assert.rejects(call('write_file', { path: 'new.txt', content: 'proposal' }), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'external')
  assert.deepEqual(fs.readdirSync(root), ['new.txt'])
})
test('backup collision fails safely without replacing either existing file', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'one.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'one.txt' })
  const copy = fs.copyFileSync
  let backup
  t.mock.method(fs, 'copyFileSync', (source, target, flags) => {
    backup = target
    fs.writeFileSync(target, 'older backup', { flag: 'wx' })
    return copy(source, target, flags)
  })
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'proposal' }), { code: 'EEXIST' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  assert.equal(fs.readFileSync(backup, 'utf8'), 'older backup')
  assert.equal(fs.readdirSync(root).length, 2)
})

test('new file is installed completely without leftover temporary links', async (t) => {
  const { root, call } = fixture(t)
  await call('write_file', { path: 'new.txt', content: 'complete' })
  const file = path.join(root, 'new.txt')
  assert.equal(fs.readFileSync(file, 'utf8'), 'complete')
  assert.equal(fs.statSync(file).nlink, 1)
  assert.deepEqual(fs.readdirSync(root), ['new.txt'])
})

test('atomic replacement requires write access to the original even in a writable directory', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'readonly.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'readonly.txt' })
  const access = fs.accessSync
  // Model an ACL denial as well as mode bits; this also works as root and on Windows.
  t.mock.method(fs, 'accessSync', (target, mode) => {
    if (target === file && mode === fs.constants.W_OK)
      throw Object.assign(Error('original is not writable'), { code: 'EACCES' })
    return access(target, mode)
  })
  await assert.rejects(call('write_file', { path: 'readonly.txt', content: 'replacement' }), { code: 'EACCES' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'original')
  assert.deepEqual(fs.readdirSync(root), ['readonly.txt'])
})
test('a real read-only original is preserved when the OS denies writes', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'readonly.txt')
  fs.writeFileSync(file, 'original')
  await call('read_file', { path: 'readonly.txt' })
  try {
    fs.chmodSync(file, 0o444)
    let denied = false
    try { fs.accessSync(file, fs.constants.W_OK) } catch { denied = true }
    if (!denied) { t.skip('OS grants write access despite mode bits, e.g. root'); return }
    await assert.rejects(call('write_file', { path: 'readonly.txt', content: 'replacement' }))
    assert.equal(fs.readFileSync(file, 'utf8'), 'original')
    assert.deepEqual(fs.readdirSync(root), ['readonly.txt'])
  } finally { fs.chmodSync(file, 0o600) }
})
test('changed text preserves ordinary rwx but never setuid or setgid', {
  skip: process.platform === 'win32' && 'POSIX special mode bits are not available on Windows',
}, async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'special.txt')
  fs.writeFileSync(file, 'original')
  fs.chmodSync(file, 0o6750)
  const original = fs.statSync(file).mode
  if (!(original & 0o6000)) { t.skip('filesystem does not retain special mode bits'); return }
  await call('read_file', { path: 'special.txt' })
  await call('write_file', { path: 'special.txt', content: 'replacement' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement')
  const mode = fs.statSync(file).mode
  assert.equal(mode & 0o777, original & 0o777)
  assert.equal(mode & 0o7000, 0)
})

test('replacement never requests special bits even when the filesystem masks them', async (t) => {
  const { root, call } = fixture(t)
  const file = path.join(root, 'special.txt')
  fs.writeFileSync(file, 'original', { mode: 0o750 })
  await call('read_file', { path: 'special.txt' })
  const lstat = fs.lstatSync, chmod = fs.fchmodSync
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const value = lstat(target, options)
    if (target === file && value) value.mode |= 0o6000
    return value
  })
  t.mock.method(fs, 'fchmodSync', (fd, mode) => {
    if (mode & 0o7000) throw Error('special bits must not be copied')
    return chmod(fd, mode)
  })
  await call('write_file', { path: 'special.txt', content: 'replacement' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement')
})

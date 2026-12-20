const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

// Запускает копию bootstrap.js рядом со встроенной заглушкой main.js.
function launch({ state, updateMain, lock = true, setup, bundledMain = "globalThis.__ran = 'bundled'" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-boot-'))
  const app = path.join(root, 'app'), data = path.join(root, 'data')
  fs.mkdirSync(app)
  fs.mkdirSync(path.join(data, 'updates', '0.5.0'), { recursive: true })
  fs.copyFileSync(path.join(__dirname, '..', 'bootstrap.js'), path.join(app, 'bootstrap.js'))
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"0.4.1"}')
  fs.writeFileSync(path.join(app, 'main.js'), bundledMain)
  fs.writeFileSync(path.join(data, 'updates', '0.5.0', 'main.js'), updateMain)
  if (state) fs.writeFileSync(path.join(data, 'updates', 'current.json'), JSON.stringify(state))
  const cleanup = setup?.({ root, app, data })
  const calls = []
  let acquired = false
  const electronApp = {
    getPath: () => data,
    requestSingleInstanceLock: () => (acquired = lock),
    hasSingleInstanceLock: () => acquired,
    quit: () => calls.push('quit'),
    relaunch: () => calls.push('relaunch'),
    exit: () => calls.push('exit'),
  }
  const load = Module._load
  Module._load = (req, ...a) => (req === 'electron' ? { app: electronApp } : load(req, ...a))
  delete globalThis.__ran
  try {
    require(path.join(app, 'bootstrap.js'))
  } finally {
    Module._load = load
    cleanup?.()
  }
  const cur = JSON.parse(fs.readFileSync(path.join(data, 'updates', 'current.json'), 'utf8').toString() || '{}')
  const result = { ran: globalThis.__ran, cur, calls }
  fs.rmSync(root, { recursive: true, force: true })
  return result
}
const ok = "globalThis.__ran = 'update'"

test('runs the staged newer version and marks it pending', () => {
  const r = launch({ state: { version: '0.5.0', pending: false }, updateMain: ok })
  assert.equal(r.ran, 'update')
  assert.equal(r.cur.pending, true)
})
test('falls back to bundled code when the previous start never finished', () => {
  const r = launch({ state: { version: '0.5.0', pending: true }, updateMain: ok })
  assert.equal(r.ran, 'bundled')
  assert.deepEqual(r.cur.bad, ['0.5.0'])
})
test('restarts cleanly and blacklists a version whose main.js throws', () => {
  const r = launch({ state: { version: '0.5.0', pending: false }, updateMain: "throw Error('boom')" })
  assert.equal(r.ran, undefined)
  assert.deepEqual(r.calls, ['relaunch', 'exit'])
  assert.deepEqual(r.cur.bad, ['0.5.0'])
})

for (const pending of [false, true]) {
  test(`secondary process leaves update state untouched (pending=${pending})`, () => {
    const state = { version: '0.5.0', pending }
    const r = launch({ state, updateMain: ok, lock: false })
    assert.deepEqual(r.cur, state)
    assert.equal(r.ran, undefined)
    assert.deepEqual(r.calls, ['quit'])
  })
}
test('partial update initialization never falls back inside the dirty process', () => {
  const r = launch({
    state: { version: '0.5.0', pending: false },
    updateMain: "globalThis.__ran = 'partial'; throw Error('after IPC registration')",
    bundledMain: "throw Error('must not load bundled code in dirty process')",
  })
  assert.equal(r.ran, 'partial')
  assert.deepEqual(r.calls, ['relaunch', 'exit'])
  assert.equal(r.cur.version, null)
})
test('invalid stored version is ignored without changing state', () => {
  const state = { version: '0.5.0/extra', pending: true }
  const r = launch({ state, updateMain: ok })
  assert.deepEqual(r.cur, state)
  assert.equal(r.ran, 'bundled')
})
test('a linked update directory is never loaded', () => {
  const r = launch({
    state: { version: '0.5.0', pending: false }, updateMain: ok,
    setup({ root, data }) {
      const target = path.join(root, 'external')
      fs.renameSync(path.join(data, 'updates', '0.5.0'), target)
      fs.symlinkSync(target, path.join(data, 'updates', '0.5.0'), 'junction')
    },
  })
  assert.equal(r.ran, 'bundled')
  assert.equal(r.cur.pending, false)
})

test('the primary process owns the lock before loading update code', () => {
  const r = launch({ state: { version: '0.5.0', pending: false },
    updateMain: "if (!require('electron').app.hasSingleInstanceLock()) throw Error('missing lock'); globalThis.__ran = 'locked'" })
  assert.equal(r.ran, 'locked')
})
test('failure replacing pending state preserves the previous complete state', () => {
  const state = { version: '0.5.0', pending: false, bad: ['0.4.9'] }
  const r = launch({ state, updateMain: ok, setup({ data }) {
    const rename = fs.renameSync
    fs.renameSync = (src, dest) => {
      if (dest === path.join(data, 'updates', 'current.json')) throw Error('simulated replacement failure')
      return rename(src, dest)
    }
    return () => { fs.renameSync = rename }
  } })
  assert.deepEqual(r.cur, state)
  assert.equal(r.ran, 'bundled')
})
for (const kind of ['root', 'state', 'nested']) {
  test(`bootstrap ignores linked ${kind} without touching linked content`, () => {
    const r = launch({ state: { version: '0.5.0', pending: false }, updateMain: ok,
      setup({ root, data }) {
        const updates = path.join(data, 'updates')
        if (kind === 'root') {
          fs.renameSync(updates, path.join(root, 'external'))
          fs.symlinkSync(path.join(root, 'external'), updates, 'junction')
        } else if (kind === 'state') {
          fs.renameSync(path.join(updates, 'current.json'), path.join(root, 'state.json'))
          fs.symlinkSync(path.join(root, 'state.json'), path.join(updates, 'current.json'))
        } else {
          fs.mkdirSync(path.join(root, 'vendor'))
          fs.symlinkSync(path.join(root, 'vendor'), path.join(updates, '0.5.0', 'vendor'), 'junction')
        }
      } })
    assert.equal(r.ran, 'bundled')
    assert.equal(r.cur.pending, false)
  })
}

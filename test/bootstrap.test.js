const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

// Запускает копию bootstrap.js рядом со встроенной заглушкой main.js.
function launch({ state, updateMain }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-boot-'))
  const app = path.join(root, 'app'), data = path.join(root, 'data')
  fs.mkdirSync(app)
  fs.mkdirSync(path.join(data, 'updates', '0.5.0'), { recursive: true })
  fs.copyFileSync(path.join(__dirname, '..', 'bootstrap.js'), path.join(app, 'bootstrap.js'))
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"0.4.1"}')
  fs.writeFileSync(path.join(app, 'main.js'), "globalThis.__ran = 'bundled'")
  fs.writeFileSync(path.join(data, 'updates', '0.5.0', 'main.js'), updateMain)
  if (state) fs.writeFileSync(path.join(data, 'updates', 'current.json'), JSON.stringify(state))
  const load = Module._load
  Module._load = (req, ...a) => (req === 'electron' ? { app: { getPath: () => data } } : load(req, ...a))
  delete globalThis.__ran
  try {
    require(path.join(app, 'bootstrap.js'))
  } finally {
    Module._load = load
  }
  const cur = JSON.parse(fs.readFileSync(path.join(data, 'updates', 'current.json'), 'utf8').toString() || '{}')
  return { ran: globalThis.__ran, cur }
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
test('falls back and blacklists a version whose main.js throws', () => {
  const r = launch({ state: { version: '0.5.0', pending: false }, updateMain: "throw Error('boom')" })
  assert.equal(r.ran, 'bundled')
  assert.deepEqual(r.cur.bad, ['0.5.0'])
})

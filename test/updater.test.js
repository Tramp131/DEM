const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { createUpdater, newer } = require('../updater')
const { sha256 } = require('../scripts/bundle-lib')

function bundle(version, files = {}) {
  const base = { 'main.js': '//', 'index.html': '<p>', 'package.json': '{"version":"' + version + '"}' }
  const all = Object.fromEntries(
    Object.entries({ ...base, ...files }).map(([k, v]) => [k, Buffer.from(v).toString('base64')]),
  )
  return zlib.gzipSync(JSON.stringify({ format: 1, version, files: all }))
}
function server(version, data, { electron = '45.8.2', sum } = {}) {
  const manifest = JSON.stringify({
    version,
    electron,
    notes: 'заметки',
    releaseUrl: 'https://example.test',
    bundle: { file: 'app-' + version + '.json.gz', size: data.length, sha256: sum || sha256(data) },
  })
  const seen = []
  return {
    seen,
    fetchImpl: async (url, opts) => {
      seen.push([url, opts.headers.Authorization])
      const name = url.split('/').pop()
      if (name === 'latest.json') return new Response(manifest)
      if (name === 'app-' + version + '.json.gz') return new Response(data)
      return new Response('', { status: 404 })
    },
  }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dem-upd-'))
const make = (dir, srv, v = '0.4.1', token = 't0k') =>
  createUpdater({ dir, version: v, electron: '45.8.2', getToken: () => token, fetchImpl: srv.fetchImpl })

test('newer compares numeric semver', () => {
  assert.ok(newer('0.4.10', '0.4.9'))
  assert.ok(newer('1.0.0', '0.99.99'))
  assert.ok(!newer('0.4.1', '0.4.1'))
  assert.ok(!newer('0.4.0', '0.4.1'))
})
test('stages a verified newer bundle and sends the token', async () => {
  const dir = tmp()
  const srv = server('0.5.0', bundle('0.5.0', { 'vendor/x.js': 'x' }))
  const r = await make(dir, srv).check()
  assert.equal(r.state, 'ready')
  assert.equal(r.version, '0.5.0')
  assert.ok(fs.existsSync(path.join(dir, '0.5.0', 'vendor', 'x.js')))
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'current.json'))).version, '0.5.0')
  assert.ok(srv.seen.every(([, h]) => h === 'token t0k'))
  assert.equal((await make(dir, srv).check()).state, 'ready')
})
test('no update when version is not newer', async () => {
  const srv = server('0.4.1', bundle('0.4.1'))
  assert.equal((await make(tmp(), srv).check()).state, 'none')
})
test('rejects wrong checksum, traversal and foreign files', async () => {
  const bad = await make(tmp(), server('0.5.0', bundle('0.5.0'), { sum: '0'.repeat(64) })).check()
  assert.equal(bad.state, 'error')
  assert.match(bad.message, /Контрольная сумма/)
  for (const name of ['../evil.js', 'run.exe', 'vendor/../../x.js']) {
    const r = await make(tmp(), server('0.5.0', bundle('0.5.0', { [name]: 'x' }))).check()
    assert.equal(r.state, 'error', name)
  }
})
test('private repo without token asks for auth; other electron needs installer', async () => {
  const srv = { fetchImpl: async () => new Response('', { status: 404 }) }
  assert.equal((await make(tmp(), srv, '0.4.1', '').check()).state, 'auth')
  const inst = await make(tmp(), server('0.5.0', bundle('0.5.0'), { electron: '99.0.0' })).check()
  assert.equal(inst.state, 'installer')
})

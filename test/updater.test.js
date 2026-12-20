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

test('invalid versions leave disk untouched and never download a bundle', async () => {
  for (const version of ['0.5.0/extra', '0.5', '0.5.0junk', 5]) {
    const root = tmp(), dir = path.join(root, 'updates')
    const bytes = bundle(version)
    let downloads = 0
    const srv = { fetchImpl: async (url) => {
      if (url.endsWith('latest.json')) return new Response(JSON.stringify({ version,
        bundle: { file: 'app.json.gz', size: bytes.length, sha256: sha256(bytes) } }))
      downloads++
      return new Response(bytes)
    } }
    assert.equal((await make(dir, srv).check()).state, 'error')
    assert.equal(downloads, 0)
    assert.equal(fs.existsSync(dir), false)
  }
})
test('successive staging keeps the running version and unrelated directories', async () => {
  const dir = tmp()
  for (const name of ['0.5.0', '0.3.0', 'notes']) fs.mkdirSync(path.join(dir, name))
  for (const v of ['0.5.0', '0.3.0']) {
    fs.writeFileSync(path.join(dir, v, 'main.js'), '//')
    fs.writeFileSync(path.join(dir, v, 'index.html'), '<p>')
    fs.writeFileSync(path.join(dir, v, 'package.json'), JSON.stringify({ version: v }))
  }
  fs.writeFileSync(path.join(dir, '0.5.0', 'confirm.html'), 'running')
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version: '0.5.0', pending: false }))
  for (const v of ['0.6.0', '0.7.0']) {
    assert.equal((await make(dir, server(v, bundle(v)), '0.5.0').check()).state, 'ready')
  }
  assert.equal(fs.readFileSync(path.join(dir, '0.5.0', 'confirm.html'), 'utf8'), 'running')
  assert.ok(fs.existsSync(path.join(dir, 'notes')))
  const updater = make(dir, server('0.7.0', bundle('0.7.0')), '0.7.0')
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version: '0.7.0', pending: true }))
  updater.markGood()
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'current.json'))).pending, false)
  assert.equal(fs.existsSync(path.join(dir, '0.3.0')), false)
  assert.ok(fs.existsSync(path.join(dir, 'notes')))
})
test('rejects links at update root, target and state without modifying their destination', async () => {
  for (const kind of ['root', 'target', 'state']) {
    const root = tmp(), dir = path.join(root, 'updates'), external = path.join(root, 'external')
    fs.mkdirSync(external)
    fs.writeFileSync(path.join(external, 'sentinel'), 'safe')
    if (kind === 'root') fs.symlinkSync(external, dir, 'junction')
    else {
      fs.mkdirSync(dir)
      if (kind === 'target') fs.symlinkSync(external, path.join(dir, '0.5.0'), 'junction')
      else {
        fs.writeFileSync(path.join(external, 'state.json'), '{"version":null}')
        fs.symlinkSync(path.join(external, 'state.json'), path.join(dir, 'current.json'))
      }
    }
    assert.equal((await make(dir, server('0.5.0', bundle('0.5.0'))).check()).state, 'error', kind)
    assert.equal(fs.readFileSync(path.join(external, 'sentinel'), 'utf8'), 'safe')
    assert.deepEqual(fs.readdirSync(external).sort(), kind === 'state' ? ['sentinel', 'state.json'] : ['sentinel'])
  }
})
test('rejects a package whose actual byte length differs from manifest', async () => {
  const bytes = bundle('0.5.0'), dir = tmp()
  const srv = { fetchImpl: async (url) => new Response(url.endsWith('latest.json')
    ? JSON.stringify({ version: '0.5.0', bundle: { file: 'app.json.gz', size: 1, sha256: sha256(bytes) } })
    : bytes) }
  assert.equal((await make(dir, srv).check()).state, 'error')
  assert.equal(fs.existsSync(path.join(dir, '0.5.0')), false)
})
test('bounds manifest reading and cancels the stream before consuming it all', async () => {
  let delivered = 0, canceled = false
  const srv = { fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) { delivered++; controller.enqueue(new Uint8Array(64 * 1024)); if (delivered === 20) controller.close() },
    cancel() { canceled = true },
  })) }
  assert.equal((await make(tmp(), srv).check()).state, 'error')
  assert.equal(canceled, true)
  assert.ok(delivered < 20)
})
test('bounds bundle reading at declared size and cancels excess data', async () => {
  let delivered = 0, canceled = false
  const srv = { fetchImpl: async (url) => {
    if (url.endsWith('latest.json')) return new Response(JSON.stringify({ version: '0.5.0',
      bundle: { file: 'app.json.gz', size: 100, sha256: '0'.repeat(64) } }))
    return new Response(new ReadableStream({
      pull(controller) { delivered++; controller.enqueue(new Uint8Array(64)); if (delivered === 10) controller.close() },
      cancel() { canceled = true },
    }))
  } }
  assert.equal((await make(tmp(), srv).check()).state, 'error')
  assert.equal(canceled, true)
  assert.ok(delivered < 6)
})

test('failed atomic state replacement keeps old JSON readable and leaves no temporary directories', async () => {
  const dir = tmp(), stateFile = path.join(dir, 'current.json')
  const old = { version: '0.4.1', pending: false, bad: [] }
  fs.writeFileSync(stateFile, JSON.stringify(old))
  const rename = fs.renameSync
  fs.renameSync = (src, dest) => {
    if (dest === stateFile) throw Error('simulated replacement failure')
    return rename(src, dest)
  }
  try { assert.equal((await make(dir, server('0.5.0', bundle('0.5.0'))).check()).state, 'error') }
  finally { fs.renameSync = rename }
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)), old)
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.')), false)
})
test('validates size metadata before requesting the package', async () => {
  for (const size of [undefined, -1, 0, '10', 30 * 1024 * 1024 + 1]) {
    let requests = 0
    const srv = { fetchImpl: async () => {
      requests++
      return new Response(JSON.stringify({ version: '0.5.0',
        bundle: { file: 'app.json.gz', size, sha256: '0'.repeat(64) } }))
    } }
    assert.equal((await make(tmp(), srv).check()).state, 'error')
    assert.equal(requests, 1)
  }
})
test('short package bodies cannot be installed', async () => {
  const bytes = bundle('0.5.0')
  const srv = { fetchImpl: async (url) => new Response(url.endsWith('latest.json')
    ? JSON.stringify({ version: '0.5.0', bundle: { file: 'app.json.gz', size: bytes.length + 1, sha256: sha256(bytes) } })
    : bytes) }
  const dir = tmp()
  assert.equal((await make(dir, srv).check()).state, 'error')
  assert.equal(fs.existsSync(path.join(dir, '0.5.0')), false)
})
test('markGood leaves a future staged version pending and retains running files', () => {
  const dir = tmp(), state = { version: '0.7.0', pending: true }
  fs.mkdirSync(path.join(dir, '0.5.0'))
  fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify(state))
  make(dir, {}, '0.5.0').markGood()
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'current.json'))), state)
  assert.ok(fs.existsSync(path.join(dir, '0.5.0')))
})

test('paths resembling versions are never reused or deleted without an installed DEM package', async (t) => {
  const dir = tmp()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, '0.5.0', 'unrelated.txt')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, 'keep')
  const result = await make(dir, server('0.5.0', bundle('0.5.0'))).check()
  assert.equal(result.state, 'error')
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep')
  for (const v of ['0.6.0', '0.7.0']) {
    assert.equal((await make(dir, server(v, bundle(v))).check()).state, 'ready')
  }
  make(dir, {}, '0.7.0').markGood()
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep')
})

test('an update cannot contain a replacement bootstrap or an ambiguous vendor path', async (t) => {
  const root = tmp(), dir = path.join(root, 'updates')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const name of ['bootstrap.js', 'vendor/.', 'vendor/..', 'vendor/bad.']) {
    const srv = server('0.5.0', bundle('0.5.0', { [name]: 'not allowed' }))
    assert.equal((await make(dir, srv).check()).state, 'error', name)
    assert.equal(fs.existsSync(dir), false, name)
  }
})

'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { inspect, publish } = require('./release')

// Настоящие git и файлы; GitHub заменён только на внешней границе, сети нет.
// На Windows git не принимает os.devNull (\\.\nul) как путь к конфигу,
// поэтому глобальный конфиг подменяем пустым временным файлом.
const emptyGitConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dem-gitcfg-')), 'config')
fs.writeFileSync(emptyGitConfig, '')
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-release-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo'), remote = path.join(root, 'remote.git')
  fs.mkdirSync(repo)
  const gh = { releases: [], calls: [] }
  function run(bin, args, { cwd = repo, allowFailure = false } = {}) {
    if (bin === 'gh') {
      gh.calls.push(args)
      if (args[0] === 'api') return JSON.stringify([gh.releases])
      if (args[0] === 'release' && args[1] === 'create') {
        gh.releases.push({ tag_name: args[2], draft: true, body: fs.readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8') })
        return ''
      }
      if (args[0] === 'release' && args[1] === 'upload') return ''
      if (args[0] === 'release' && args[1] === 'edit') {
        gh.releases.find((r) => r.tag_name === args[2]).draft = false
        return ''
      }
      throw Error('Unexpected mocked GitHub request: ' + args.join(' '))
    }
    const r = spawnSync(bin, args, { cwd, encoding: 'utf8', env: { ...process.env,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyGitConfig,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@localhost',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@localhost' } })
    if (r.error) throw r.error
    if (r.status && !allowFailure) throw Error(r.stderr || r.stdout)
    return allowFailure ? r : r.stdout.trim()
  }
  run('git', ['init', '--bare', remote])
  run('git', ['init', '-b', 'master'])
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.5.0', repository: 'owner/repo', devDependencies: { electron: '45.8.2' } }))
  fs.writeFileSync(path.join(repo, 'main.js'), '// fixture')
  fs.writeFileSync(path.join(repo, 'index.html'), '<p>fixture</p>')
  run('git', ['add', '.']); run('git', ['commit', '-m', 'fixture'])
  const sha = run('git', ['rev-parse', 'HEAD'])
  run('git', ['remote', 'add', 'origin', remote]); run('git', ['push', 'origin', 'master'])
  run('git', ['checkout', '--orphan', 'publish']); run('git', ['rm', '-rf', '.'])
  fs.writeFileSync(path.join(repo, 'latest.json'), JSON.stringify({ version: '0.4.0' }))
  run('git', ['add', '.']); run('git', ['commit', '-m', 'initial publish'])
  run('git', ['push', 'origin', 'publish']); run('git', ['checkout', 'master'])
  const options = { cwd: repo, sha, repository: 'owner/repo', run }
  const latest = () => JSON.parse(run('git', ['show', 'origin/publish:latest.json']))
  return { root, repo, gh, run, sha, options, latest }
}

function artifacts(f) {
  const names = [
    'DEM-Setup-0.5.0-x64.exe',
    'DEM-0.5.0-linux-x86_64.AppImage', 'DEM-0.5.0-linux-amd64.deb',
    'DEM-0.5.0-mac-arm64.dmg', 'DEM-0.5.0-mac-arm64.zip',
    'DEM-0.5.0-mac-x64.dmg', 'DEM-0.5.0-mac-x64.zip',
  ]
  const dir = path.join(f.repo, 'artifacts')
  fs.mkdirSync(dir)
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'fixture')
  return { dir, names }
}

test('inspect rejects an existing version tag pointing at another commit', (t) => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later')
  f.run('git', ['add', '.']); f.run('git', ['commit', '-m', 'later'])
  f.run('git', ['tag', 'v0.5.0'])
  f.run('git', ['checkout', '--detach', f.sha])
  assert.throws(() => inspect(f.options), /друг.*коммит/i)
  assert.deepEqual(f.gh.calls, [])
})
test('published same-SHA release can finish manifest publication without rebuilding', (t) => {
  const f = fixture(t)
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'original release notes' })
  assert.equal(inspect(f.options).needsBuild, false)
  publish(f.options)
  assert.equal(f.latest().version, '0.5.0')
  assert.equal(f.latest().sourceSha, f.sha)
  assert.equal(f.latest().notes, 'original release notes')
  assert.equal(f.gh.calls.some((args) => args[0] === 'release'), false)
})
test('repeating a successful publication is a no-op for publish branch', (t) => {
  const f = fixture(t)
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'notes' })
  publish(f.options)
  const first = f.run('git', ['rev-parse', 'origin/publish'])
  publish(f.options)
  assert.equal(f.run('git', ['rev-parse', 'origin/publish']), first)
})
test('replaying an old release cannot downgrade an already newer manifest', (t) => {
  const f = fixture(t)
  f.run('git', ['checkout', 'publish'])
  fs.writeFileSync(path.join(f.repo, 'latest.json'), JSON.stringify({ version: '0.9.0', notes: 'newer' }))
  f.run('git', ['add', '.']); f.run('git', ['commit', '-m', 'newer'])
  f.run('git', ['push', 'origin', 'publish']); f.run('git', ['checkout', 'master'])
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'old' })
  const first = f.run('git', ['rev-parse', 'origin/publish'])
  publish(f.options)
  assert.equal(f.latest().version, '0.9.0')
  assert.equal(f.run('git', ['rev-parse', 'origin/publish']), first)
})
test('new release is drafted for exact SHA then published with assets', (t) => {
  const f = fixture(t)
  artifacts(f)
  assert.equal(inspect(f.options).needsBuild, true)
  publish(f.options)
  const create = f.gh.calls.find((args) => args[1] === 'create')
  assert.equal(create[create.indexOf('--target') + 1], f.sha)
  assert.ok(create.includes('--draft'))
  assert.equal(f.gh.releases[0].draft, false)
  assert.equal(f.latest().version, '0.5.0')
})

test('an interrupted draft without a tag resumes only for its explicit target SHA', (t) => {
  const f = fixture(t)
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: true, body: 'draft notes', target_commitish: f.sha })
  artifacts(f)
  assert.equal(inspect(f.options).needsBuild, true)
  publish(f.options)
  assert.equal(f.gh.calls.some((args) => args[1] === 'create'), false)
  assert.equal(f.gh.releases[0].draft, false)
  assert.equal(f.latest().notes, 'draft notes')
})
test('an untagged draft for a different target is rejected', (t) => {
  const f = fixture(t)
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: true, body: 'other', target_commitish: 'master' })
  assert.throws(() => inspect(f.options), /друг.*коммит|SHA/i)
})

test('same version with conflicting provenance leaves publish unchanged', (t) => {
  const f = fixture(t)
  f.run('git', ['checkout', 'publish'])
  fs.writeFileSync(path.join(f.repo, 'latest.json'), JSON.stringify({ version: '0.5.0',
    sourceSha: '0'.repeat(40), bundle: { sha256: '0'.repeat(64) } }))
  f.run('git', ['add', '.']); f.run('git', ['commit', '-m', 'conflicting publication'])
  f.run('git', ['push', 'origin', 'publish']); f.run('git', ['checkout', 'master'])
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'notes' })
  const first = f.run('git', ['rev-parse', 'origin/publish'])
  assert.throws(() => publish(f.options), /другой код/)
  assert.equal(f.run('git', ['rev-parse', 'origin/publish']), first)
})


test('a commit without version bump skips an already published ancestor tag', (t) => {
  const f = fixture(t)
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'published' })
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later')
  f.run('git', ['add', '.']); f.run('git', ['commit', '-m', 'no version bump'])
  const options = { ...f.options, sha: f.run('git', ['rev-parse', 'HEAD']) }
  const plan = inspect(options)
  assert.equal(plan.skip, true)
  assert.equal(plan.needsBuild, false)
  assert.deepEqual(publish(options), { state: 'skipped' })
  assert.equal(f.latest().version, '0.4.0')
  assert.equal(f.gh.calls.some((args) => args[0] === 'release'), false)
})

test('an ancestor tag whose release is still a draft cannot be reused by a later commit', (t) => {
  const f = fixture(t)
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: true, target_commitish: f.sha })
  fs.writeFileSync(path.join(f.repo, 'later.txt'), 'later')
  f.run('git', ['add', '.']); f.run('git', ['commit', '-m', 'later'])
  assert.throws(() => inspect({ ...f.options, sha: f.run('git', ['rev-parse', 'HEAD']) }), /друг.*коммит/i)
})

test('publication uses the fetched commit without a remote-tracking publish branch', (t) => {
  const f = fixture(t)
  f.run('git', ['tag', 'v0.5.0'])
  f.gh.releases.push({ tag_name: 'v0.5.0', draft: false, body: 'notes' })
  f.run('git', ['config', 'remote.origin.fetch', '+refs/heads/master:refs/remotes/origin/master'])
  f.run('git', ['update-ref', '-d', 'refs/remotes/origin/publish'])
  assert.equal(publish(f.options).state, 'published')
  const manifest = JSON.parse(f.run('git', ['--git-dir=' + path.join(f.root, 'remote.git'), 'show', 'publish:latest.json']))
  assert.equal(manifest.version, '0.5.0')
})

test('each missing platform installer blocks release mutation', (t) => {
  const f = fixture(t)
  const a = artifacts(f)
  for (const name of a.names) {
    fs.unlinkSync(path.join(a.dir, name))
    assert.throws(() => publish(f.options), /артефакт|установщик/i)
    assert.equal(f.gh.calls.some((args) => args[0] === 'release'), false)
    fs.writeFileSync(path.join(a.dir, name), 'fixture')
  }
  fs.writeFileSync(path.join(a.dir, a.names[0]), '')
  assert.throws(() => publish(f.options), /артефакт|установщик/i)
  assert.equal(f.gh.calls.some((args) => args[0] === 'release'), false)
})


test('installer names match the installed electron-builder artifact expansion', (t) => {
  try {
    require.resolve('app-builder-lib')
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e
    t.skip('Install devDependencies to verify the builder templates')
    return
  }
  const { PlatformPackager, Platform, Arch } = require('app-builder-lib')
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json')))
  const packager = Object.create(PlatformPackager.prototype)
  packager.info = { config: pkg.build }
  packager.platformSpecificBuildOptions = {}
  packager.appInfo = { version: '0.5.0', productName: 'DEM', sanitizedProductName: 'DEM' }
  const cases = [
    [Platform.LINUX, Arch.x64, 'AppImage', 'DEM-0.5.0-linux-x86_64.AppImage'],
    [Platform.LINUX, Arch.x64, 'deb', 'DEM-0.5.0-linux-amd64.deb'],
    [Platform.MAC, Arch.x64, 'dmg', 'DEM-0.5.0-mac-x64.dmg'],
    [Platform.MAC, Arch.x64, 'zip', 'DEM-0.5.0-mac-x64.zip'],
    [Platform.MAC, Arch.arm64, 'dmg', 'DEM-0.5.0-mac-arm64.dmg'],
    [Platform.MAC, Arch.arm64, 'zip', 'DEM-0.5.0-mac-arm64.zip'],
  ]
  for (const [platform, arch, ext, expected] of cases) {
    packager.platform = platform
    assert.equal(packager.expandArtifactNamePattern({}, ext, arch), expected)
  }
})

test('release refuses unrelated files alongside the expected installers', (t) => {
  const f = fixture(t)
  const { dir } = artifacts(f)
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'not a release asset')
  assert.throws(() => publish(f.options), /артефакт/)
  assert.equal(f.gh.calls.some((args) => args[0] === 'release'), false)
})

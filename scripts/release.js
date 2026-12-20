'use strict'
// Оркестрация GitHub Release и publish. Команды принимают массивы аргументов,
// без shell; повторный запуск продолжает выпуск только для того же коммита.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pack, sha256 } = require('./bundle-lib')
const validVersion = (v) => typeof v === 'string' &&
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) &&
  v.split('.').every((n) => Number.isSafeInteger(Number(n)))
function compare(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  return 0
}
function runCommand(bin, args, { cwd, allowFailure = false } = {}) {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFailure)
    throw Error(`${bin}: ${result.stderr || result.stdout || 'команда не завершена'}`)
  return allowFailure ? result : result.stdout.trim()
}
function inspect({ cwd = process.cwd(), sha, repository, run = runCommand }) {
  if (!/^[a-f0-9]{40}$/.test(sha || '')) throw Error('Нужен SHA коммита события')
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw Error('Некорректный репозиторий')
  if (run('git', ['rev-parse', 'HEAD'], { cwd }) !== sha) throw Error('Рабочая копия не соответствует SHA события')
  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))
  if (!validVersion(pkg.version)) throw Error('Некорректная версия package.json')
  const tag = 'v' + pkg.version
  const found = run('git', ['show-ref', '--verify', '--quiet', 'refs/tags/' + tag], { cwd, allowFailure: true })
  if (found.status !== 0 && found.status !== 1) throw Error('Не удалось проверить тег')
  const tagExists = found.status === 0
  let ancestorTag = false
  if (tagExists && run('git', ['rev-parse', `${tag}^{commit}`], { cwd }) !== sha) {
    const ancestor = run('git', ['merge-base', '--is-ancestor', `${tag}^{commit}`, sha],
      { cwd, allowFailure: true })
    if (ancestor.status !== 0 && ancestor.status !== 1)
      throw Error('Не удалось проверить предка тега')
    if (ancestor.status !== 0) throw Error('Этот номер версии уже связан с другим коммитом')
    ancestorTag = true
  }
  // --slurp сохраняет страницы отдельно; ошибки API не считаются отсутствием релиза.
  const pages = JSON.parse(run('gh', ['api', '--paginate', '--slurp',
    `repos/${repository}/releases?per_page=100`], { cwd }))
  const release = pages.flat().find((r) => r.tag_name === tag)
  if (release && !tagExists && (!release.draft || release.target_commitish !== sha))
    throw Error('У релиза отсутствует тег или draft указывает на другой SHA коммита')
  if (ancestorTag && (!release || release.draft))
    throw Error('Этот номер версии уже связан с другим коммитом, релиз ещё не опубликован')
  return { version: pkg.version, pkg, tag, release, skip: ancestorTag,
    needsBuild: !ancestorTag && (!release || release.draft) }
}
function filesIn(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return filesIn(file)
    if (!entry.isFile()) throw Error('Недопустимый артефакт: ' + file)
    return [file]
  }).sort()
}
function publish(options) {
  const { cwd = process.cwd(), sha, repository, run = runCommand } = options
  const plan = inspect(options)
  if (plan.skip) return { state: 'skipped' }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dem-publish-'))
  const worktree = path.join(temp, 'publish')
  let attached = false
  try {
    let notes = plan.release?.body || ''
    if (plan.needsBuild) {
      const artifacts = filesIn(path.join(cwd, 'artifacts'))
      // These names are produced by package.json artifactName and the Windows
      // NSIS workflow. electron-builder maps x64 to x86_64 for AppImage
      // and amd64 for deb. Validate the set before changing any Release.
      const expected = [
        `DEM-Setup-${plan.version}-x64.exe`,
        `DEM-${plan.version}-linux-x86_64.AppImage`,
        `DEM-${plan.version}-linux-amd64.deb`,
        ...['arm64', 'x64'].flatMap((arch) => ['dmg', 'zip'].map((ext) =>
          `DEM-${plan.version}-mac-${arch}.${ext}`)),
      ]
      if (artifacts.length !== expected.length) throw Error('Неверный набор артефактов выпуска')
      for (const name of expected) {
        const matching = artifacts.filter((file) => path.basename(file) === name)
        if (matching.length !== 1 || fs.statSync(matching[0]).size === 0)
          throw Error('Отсутствует, пуст или дублируется артефакт установщика: ' + name)
      }
      if (!plan.release) {
        notes = run('git', ['log', '--pretty=- %s', '-n', '20', sha], { cwd }) + '\n'
        const notesFile = path.join(temp, 'notes.md')
        fs.writeFileSync(notesFile, notes)
        run('gh', ['release', 'create', plan.tag, '--repo', repository, '--target', sha,
          '--draft', '--title', 'DEM ' + plan.version, '--notes-file', notesFile], { cwd })
      }
      // Незавершённый draft можно восстановить: активы заменяются до публикации.
      run('gh', ['release', 'upload', plan.tag, ...artifacts, '--repo', repository, '--clobber'], { cwd })
      run('gh', ['release', 'edit', plan.tag, '--repo', repository, '--draft=false'], { cwd })
    }
    run('git', ['fetch', 'origin', 'publish'], { cwd })
    run('git', ['worktree', 'add', '--detach', worktree, 'FETCH_HEAD'], { cwd })
    attached = true
    const latestFile = path.join(worktree, 'latest.json')
    const old = fs.existsSync(latestFile) ? JSON.parse(fs.readFileSync(latestFile, 'utf8')) : null
    if (old && !validVersion(old.version)) throw Error('Некорректная версия существующего манифеста')
    // Повтор более старого workflow никогда не понижает latest.json.
    if (old && compare(old.version, plan.version) > 0) return { state: 'newer' }
    const bundle = pack(cwd)
    if (bundle.version !== plan.version) throw Error('Версия пакета изменилась во время выпуска')
    const sum = sha256(bundle.data)
    if (old?.version === plan.version) {
      if ((old.sourceSha && old.sourceSha !== sha) || old.bundle?.sha256 !== sum)
        throw Error('Существующая версия publish содержит другой код')
      const file = path.join(worktree, `app-${plan.version}.json.gz`)
      if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === sum) return { state: 'unchanged' }
    }
    const filename = `app-${plan.version}.json.gz`
    fs.writeFileSync(path.join(worktree, filename), bundle.data)
    const manifest = { version: plan.version, electron: plan.pkg.devDependencies.electron,
      sourceSha: sha, notes: notes.slice(0, 4000),
      bundle: { file: filename, size: bundle.data.length, sha256: sum },
      releaseUrl: `https://github.com/${repository}/releases/tag/${plan.tag}` }
    fs.writeFileSync(latestFile, JSON.stringify(manifest, null, 2) + '\n')
    const bundles = fs.readdirSync(worktree).map((name) => {
      const m = /^app-(.+)\.json\.gz$/.exec(name)
      return m && validVersion(m[1]) ? { name, version: m[1] } : null
    }).filter(Boolean).sort((a, b) => compare(b.version, a.version))
    for (const { name } of bundles.slice(3)) fs.unlinkSync(path.join(worktree, name))
    run('git', ['add', '--all'], { cwd: worktree })
    const diff = run('git', ['diff', '--cached', '--quiet'], { cwd: worktree, allowFailure: true })
    if (diff.status === 0) return { state: 'unchanged' }
    if (diff.status !== 1) throw Error('Не удалось проверить изменения publish')
    run('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=github-actions[bot]@users.noreply.github.com',
      'commit', '-m', 'publish: ' + plan.version], { cwd: worktree })
    run('git', ['push', 'origin', 'HEAD:refs/heads/publish'], { cwd: worktree })
    return { state: 'published' }
  } finally {
    if (attached) run('git', ['worktree', 'remove', '--force', worktree], { cwd })
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
if (require.main === module) {
  const options = { sha: process.env.RELEASE_SHA, repository: process.env.GITHUB_REPOSITORY }
  try {
    if (process.argv[2] === 'inspect') {
      const plan = inspect(options)
      const outputs = `version=${plan.version}\ntag=${plan.tag}\nneeds_build=${plan.needsBuild}\nskip=${plan.skip}\n`
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, outputs)
      else process.stdout.write(outputs)
    } else if (process.argv[2] === 'publish') console.log(publish(options).state)
    else throw Error('Использование: node scripts/release.js inspect|publish')
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
module.exports = { inspect, publish }

'use strict'
// Пакет кода проверяется до установки; bootstrap выбирает его при следующем запуске.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')

const maxBundle = 30 * 1024 * 1024
const maxManifest = 256 * 1024
const allowed = /^(?!bootstrap\.js$)(?:[\w-][\w.-]*\.(?:js|css|html)|icon\.png|mark\.svg|package\.json|vendor\/[\w-][\w.-]*[\w-]|vendor\/[\w-])$/i
function validVersion(v) {
  return typeof v === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v) &&
    v.split('.').every((n) => Number.isSafeInteger(Number(n)))
}
function newer(a, b) {
  if (!validVersion(a) || !validVersion(b)) return false
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}
function stat(file) {
  try { return fs.lstatSync(file) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}
function directory(file) {
  const s = stat(file)
  if (!s || s.isSymbolicLink() || !s.isDirectory()) throw Error('Небезопасный каталог обновлений')
}
function regular(file) {
  const s = stat(file)
  if (s && (s.isSymbolicLink() || !s.isFile())) throw Error('Небезопасное состояние обновления')
  return s
}
function readJson(file) {
  if (!regular(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function safeTree(dir) {
  directory(dir)
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name), s = stat(file)
    if (!s || s.isSymbolicLink() || (!s.isDirectory() && !s.isFile()))
      throw Error('Недопустимый файл обновления')
    if (s.isDirectory()) safeTree(file)
  }
}
function installed(dir, version) {
  safeTree(dir)
  if (readJson(path.join(dir, 'package.json'))?.version !== version ||
    !regular(path.join(dir, 'main.js')) || !regular(path.join(dir, 'index.html')))
    throw Error('Каталог обновления занят другими файлами')
}
const badVersions = (s) => Array.isArray(s?.bad) ? s.bad.filter(validVersion) : []
function createUpdater({ dir, version, electron, getToken = () => '', fetchImpl = fetch,
  repo = 'Tramp131/DEM', branch = 'publish' }) {
  const stateFile = path.join(dir, 'current.json')
  let busy = false
  function saveState(state) {
    directory(dir)
    regular(stateFile)
    const tmp = fs.mkdtempSync(path.join(dir, '.state-'))
    try {
      fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(state), { flag: 'wx', mode: 0o600 })
      fs.renameSync(path.join(tmp, 'state.json'), stateFile)
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  }
  async function get(file, token, limit, asBuffer = false) {
    const res = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/${file}`, {
      headers: token ? { Authorization: 'token ' + token } : {},
      signal: AbortSignal.timeout(60000), redirect: 'follow',
    })
    if ([404, 401, 403].includes(res.status)) {
      await res.body?.cancel()
      return { auth: true, status: res.status }
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw Error('GitHub ответил ' + res.status)
    }
    const reader = res.body?.getReader()
    if (!reader) throw Error('Пустой ответ обновления')
    // Один ограниченный буфер: множество мелких chunks не раздувает массив объектов.
    const body = Buffer.allocUnsafe(limit)
    let size = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength > limit - size) throw Error('Ответ обновления слишком большой')
        body.set(value, size)
        size += value.byteLength
      }
    } catch (e) {
      try { await reader.cancel() } catch {}
      throw e
    } finally { reader.releaseLock() }
    return { body: asBuffer ? body.subarray(0, size) : body.toString('utf8', 0, size) }
  }
  function stage(data, manifest) {
    const bundle = JSON.parse(zlib.gunzipSync(data, { maxOutputLength: 4 * maxBundle }))
    if (bundle.format !== 1 || bundle.version !== manifest.version ||
      !bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files))
      throw Error('Пакет не соответствует манифесту')
    // Полная проверка метаданных выполняется до любых изменений на диске.
    for (const [name, b64] of Object.entries(bundle.files))
      if (!allowed.test(name) || typeof b64 !== 'string') throw Error('Недопустимый файл в пакете: ' + name)
    for (const name of ['main.js', 'index.html', 'package.json'])
      if (!Object.hasOwn(bundle.files, name)) throw Error('В пакете нет ' + name)
    const pkg = JSON.parse(Buffer.from(bundle.files['package.json'], 'base64').toString('utf8'))
    if (pkg.version !== manifest.version) throw Error('Версия package.json не соответствует манифесту')
    if (!stat(dir)) fs.mkdirSync(dir, { recursive: true })
    directory(dir)
    regular(stateFile)
    const target = path.join(dir, manifest.version)
    if (stat(target)) installed(target, manifest.version)
    const old = readJson(stateFile) || {}
    const tmp = fs.mkdtempSync(path.join(dir, '.stage-'))
    try {
      for (const [name, b64] of Object.entries(bundle.files)) {
        const file = path.join(tmp, name)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, Buffer.from(b64, 'base64'), { flag: 'wx', mode: 0o600 })
      }
      if (stat(target)) {
        installed(target, manifest.version)
        fs.rmSync(target, { recursive: true })
      }
      fs.renameSync(tmp, target)
      saveState({ ...old, bad: badVersions(old), version: manifest.version, pending: false })
    } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
    // До успешного старта новой версии ничего не очищаем: старый процесс ещё работает.
  }
  function cleanAfterStart() {
    const versions = fs.readdirSync(dir).filter(validVersion)
      .sort((a, b) => newer(a, b) ? -1 : newer(b, a) ? 1 : 0)
    let keptPrevious = false
    for (const v of versions) {
      if (!newer(version, v)) continue
      const full = path.join(dir, v)
      // Только проверенные пакеты DEM. Имя каталога само по себе недостаточно.
      try {
        installed(full, v)
        if (!keptPrevious) keptPrevious = true
        else fs.rmSync(full, { recursive: true })
      } catch {}
    }
  }
  return {
    async check() {
      if (busy) return { state: 'busy' }
      busy = true
      try {
        // Не создаём updates, пока не проверены метаданные публикации.
        if (stat(dir)) directory(dir)
        regular(stateFile)
        const token = getToken(), m = await get('latest.json', token, maxManifest)
        if (m.auth) return { state: 'auth', message: token
          ? 'GitHub отклонил токен или не нашёл ветку publish'
          : 'Репозиторий закрытый: укажите токен GitHub с правом чтения' }
        const manifest = JSON.parse(m.body)
        if (!validVersion(manifest?.version) || typeof manifest.bundle?.file !== 'string' ||
          !/^[\w-][\w.-]*\.json\.gz$/.test(manifest.bundle.file) ||
          !Number.isSafeInteger(manifest.bundle.size) || manifest.bundle.size <= 0 ||
          manifest.bundle.size > maxBundle || typeof manifest.bundle.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(manifest.bundle.sha256)) throw Error('Некорректный манифест обновления')
        if (!newer(manifest.version, version)) return { state: 'none' }
        const target = path.join(dir, manifest.version)
        if (stat(target)) installed(target, manifest.version)
        const staged = readJson(stateFile)
        if (staged?.version === manifest.version && stat(target))
          return { state: 'ready', version: manifest.version, notes: manifest.notes }
        if (badVersions(staged).includes(manifest.version)) return { state: 'none' }
        if (manifest.electron && manifest.electron !== electron) return {
          state: 'installer', version: manifest.version, notes: manifest.notes, url: manifest.releaseUrl,
          message: 'Версия ' + manifest.version + ' требует полной переустановки',
        }
        const b = await get(manifest.bundle.file, token, manifest.bundle.size, true)
        if (b.auth) return { state: 'auth', message: 'Нет доступа к пакету обновления' }
        if (b.body.length !== manifest.bundle.size) throw Error('Размер пакета не соответствует манифесту')
        const sum = crypto.createHash('sha256').update(b.body).digest('hex')
        if (sum !== manifest.bundle.sha256) throw Error('Контрольная сумма пакета не совпала')
        stage(b.body, manifest)
        return { state: 'ready', version: manifest.version, notes: manifest.notes }
      } catch (e) { return { state: 'error', message: e.message } }
      finally { busy = false }
    },
    markGood() {
      if (!stat(dir)) return
      directory(dir)
      const s = readJson(stateFile)
      if (!validVersion(version) || s?.version !== version) return
      safeTree(path.join(dir, version))
      if (s.pending) saveState({ ...s, pending: false })
      cleanAfterStart()
    },
  }
}
module.exports = { createUpdater, newer }

'use strict'
// Автообновление: читает latest.json из ветки publish, скачивает пакет кода,
// проверяет SHA-256 и раскладывает его в <userData>/updates/<версия>.
// Новая версия подхватывается bootstrap.js при следующем запуске.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')

const maxBundle = 30 * 1024 * 1024
const allowed = /^(?:[\w.-]+\.(?:js|css|html)|icon\.png|mark\.svg|package\.json|vendor\/[\w.-]+)$/

function num(v) {
  return String(v).split('-')[0].split('.').map((x) => parseInt(x, 10) || 0)
}
function newer(a, b) {
  const x = num(a), y = num(b)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0)
  return false
}
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function createUpdater({
  dir,
  version,
  electron,
  getToken = () => '',
  fetchImpl = fetch,
  repo = 'Tramp131/DEM',
  branch = 'publish',
}) {
  const stateFile = path.join(dir, 'current.json')
  let busy = false
  async function get(file, token, asBuffer) {
    const res = await fetchImpl(
      `https://raw.githubusercontent.com/${repo}/${branch}/${file}`,
      {
        headers: token ? { Authorization: 'token ' + token } : {},
        signal: AbortSignal.timeout(60000),
        redirect: 'follow',
      },
    )
    if (res.status === 404 || res.status === 401 || res.status === 403)
      return { auth: true, status: res.status }
    if (!res.ok) throw Error('GitHub ответил ' + res.status)
    return { body: asBuffer ? Buffer.from(await res.arrayBuffer()) : await res.text() }
  }
  function stage(data, manifest) {
    const bundle = JSON.parse(zlib.gunzipSync(data, { maxOutputLength: 4 * maxBundle }))
    if (bundle.format !== 1 || bundle.version !== manifest.version)
      throw Error('Пакет не соответствует манифесту')
    const target = path.join(dir, manifest.version)
    const tmp = target + '.tmp'
    fs.rmSync(tmp, { recursive: true, force: true })
    for (const [name, b64] of Object.entries(bundle.files)) {
      if (!allowed.test(name)) throw Error('Недопустимый файл в пакете: ' + name)
      const file = path.join(tmp, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, Buffer.from(b64, 'base64'))
    }
    for (const must of ['main.js', 'index.html', 'package.json'])
      if (!fs.existsSync(path.join(tmp, must))) throw Error('В пакете нет ' + must)
    fs.rmSync(target, { recursive: true, force: true })
    fs.renameSync(tmp, target)
    const old = readJson(stateFile) || {}
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ bad: old.bad || [], version: manifest.version, pending: false }),
    )
    // Оставляем текущую и одну предыдущую версию.
    for (const d of fs.readdirSync(dir)) {
      const full = path.join(dir, d)
      if (d !== manifest.version && d !== old.version && fs.statSync(full).isDirectory())
        fs.rmSync(full, { recursive: true, force: true })
    }
  }
  return {
    // Возвращает { state: none | ready | installer | auth | error, version?, notes?, message? }
    async check() {
      if (busy) return { state: 'busy' }
      busy = true
      try {
        fs.mkdirSync(dir, { recursive: true })
        const token = getToken()
        const m = await get('latest.json', token)
        if (m.auth)
          return {
            state: 'auth',
            message: token
              ? 'GitHub отклонил токен или не нашёл ветку publish'
              : 'Репозиторий закрытый: укажите токен GitHub с правом чтения',
          }
        const manifest = JSON.parse(m.body)
        if (!manifest.version || !manifest.bundle?.file || !/^[\w.-]+$/.test(manifest.bundle.file))
          return { state: 'none' }
        if (!newer(manifest.version, version)) return { state: 'none' }
        const staged = readJson(stateFile)
        if (staged?.version === manifest.version && fs.existsSync(path.join(dir, manifest.version)))
          return { state: 'ready', version: manifest.version, notes: manifest.notes }
        if ((staged?.bad || []).includes(manifest.version))
          return { state: 'none' }
        if (manifest.electron && manifest.electron !== electron)
          return {
            state: 'installer',
            version: manifest.version,
            notes: manifest.notes,
            url: manifest.releaseUrl,
            message: 'Версия ' + manifest.version + ' требует полной переустановки',
          }
        if (manifest.bundle.size > maxBundle) throw Error('Пакет слишком большой')
        const b = await get(manifest.bundle.file, token, true)
        if (b.auth) return { state: 'auth', message: 'Нет доступа к пакету обновления' }
        const sum = crypto.createHash('sha256').update(b.body).digest('hex')
        if (sum !== manifest.bundle.sha256) throw Error('Контрольная сумма пакета не совпала')
        stage(b.body, manifest)
        return { state: 'ready', version: manifest.version, notes: manifest.notes }
      } catch (e) {
        return { state: 'error', message: e.message }
      } finally {
        busy = false
      }
    },
    // Вызывается после успешной загрузки окна: запуск считается удачным.
    markGood() {
      const s = readJson(stateFile)
      if (s?.pending) fs.writeFileSync(stateFile, JSON.stringify({ ...s, pending: false }))
    },
  }
}
module.exports = { createUpdater, newer }

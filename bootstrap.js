'use strict'
// Самодостаточная точка входа; доставляется только с полной сборкой.
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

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
function readJson(file) {
  try {
    const s = stat(file)
    if (!s || s.isSymbolicLink() || !s.isFile()) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return null }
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
function saveState(base, state) {
  directory(base)
  const file = path.join(base, 'current.json'), s = stat(file)
  if (s && (s.isSymbolicLink() || !s.isFile())) throw Error('Небезопасное состояние обновления')
  const tmp = fs.mkdtempSync(path.join(base, '.state-'))
  try {
    fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    fs.renameSync(path.join(tmp, 'state.json'), file)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
const badVersions = (s) => Array.isArray(s.bad) ? s.bad.filter(validVersion) : []
function choose(base) {
  directory(base)
  const state = readJson(path.join(base, 'current.json'))
  if (!validVersion(state?.version)) return null
  const dir = path.join(base, state.version)
  // Проверка пути и всего дерева предшествует даже изменению pending.
  safeTree(dir)
  if (state.pending) {
    saveState(base, { ...state, version: null, bad: [...badVersions(state), state.version], pending: false })
    return null
  }
  const own = readJson(path.join(__dirname, 'package.json'))?.version
  if (badVersions(state).includes(state.version) || !newer(state.version, own) ||
    !stat(path.join(dir, 'main.js'))?.isFile()) return null
  saveState(base, { ...state, pending: true })
  return dir
}
// Вторичный процесс не должен читать/менять current.json или загружать main.js.
if (!app.hasSingleInstanceLock?.() && !app.requestSingleInstanceLock()) app.quit()
else {
  const base = path.join(app.getPath('userData'), 'updates')
  let dir = null
  try { dir = choose(base) } catch {}
  try {
    require(dir ? path.join(dir, 'main.js') : './main.js')
  } catch (e) {
    if (!dir) throw e
    // Частично загруженный main мог зарегистрировать IPC. Откат — в новом процессе.
    let saved = false
    try {
      const s = readJson(path.join(base, 'current.json')) || {}
      saveState(base, { ...s, version: null, bad: [...badVersions(s), path.basename(dir)], pending: false })
      saved = true
    } catch {}
    if (saved) app.relaunch()
    app.exit(1)
  }
}

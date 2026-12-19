'use strict'
// Точка входа. Запускает код из каталога обновления, если там лежит версия
// новее встроенной и предыдущий запуск закончился успешно. Иначе — встроенный код.
// Файл намеренно самодостаточен и не входит в пакет обновления.
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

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
function choose() {
  const base = path.join(app.getPath('userData'), 'updates')
  const stateFile = path.join(base, 'current.json')
  const state = readJson(stateFile)
  if (!state?.version) return null
  const save = (s) => fs.writeFileSync(stateFile, JSON.stringify(s))
  // Прошлый запуск этой версии не дошёл до успешной загрузки окна — откат.
  if (state.pending) {
    save({ ...state, version: null, bad: [...(state.bad || []), state.version], pending: false })
    return null
  }
  const dir = path.join(base, state.version)
  const own = readJson(path.join(__dirname, 'package.json'))?.version
  if (
    (state.bad || []).includes(state.version) ||
    !newer(state.version, own) ||
    !fs.existsSync(path.join(dir, 'main.js'))
  )
    return null
  save({ ...state, pending: true })
  return dir
}
let dir = null
try {
  dir = choose()
} catch {}
try {
  require(dir ? path.join(dir, 'main.js') : './main.js')
} catch (e) {
  if (!dir) throw e
  try {
    const f = path.join(app.getPath('userData'), 'updates', 'current.json')
    const s = readJson(f) || {}
    fs.writeFileSync(f, JSON.stringify({ ...s, version: null, bad: [...(s.bad || []), path.basename(dir)], pending: false }))
  } catch {}
  require('./main.js')
}

'use strict'
// Настройки: атомарная запись с fsync и запасная копия на случай повреждения.
const fs = require('node:fs')

function write(file, text) {
  const fd = fs.openSync(file + '.new', 'w', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(file + '.new', file)
}

function save(file, data) {
  const text = JSON.stringify(data)
  write(file, text)
  // Копия содержит то же самое: удалённые ключи не остаются в старой версии.
  write(file + '.bak', text)
}

function parse(file) {
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true }
    if (error instanceof SyntaxError) return { damaged: true }
    throw error
  }
}

function load(file, fallback, warn = () => {}) {
  const main = parse(file)
  if ('value' in main) {
    // Настройки прежних версий получают копию при первом же запуске.
    if (!fs.existsSync(file + '.bak')) write(file + '.bak', JSON.stringify(main.value))
    return main.value
  }
  if (main.missing) return fallback
  fs.copyFileSync(file, file + '.damaged-' + Date.now())
  const backup = parse(file + '.bak')
  if ('value' in backup) {
    save(file, backup.value)
    warn('Файл настроек был повреждён и восстановлен из запасной копии.')
    return backup.value
  }
  warn('Файл настроек повреждён. Он сохранён рядом, подключения нужно настроить заново.')
  return fallback
}

module.exports = { load, save }

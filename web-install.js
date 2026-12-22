'use strict'
// Extension sources travel in the same signed/verified app bundle as DEM.
// Chromium requires a directory on disk, including when DEM runs from ASAR.
const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const path = require('node:path')
const files = ['web-addon.js', 'web-dom.js', 'web-popup.html', 'web-popup.css', 'web-popup.js']
const manifest = {
  manifest_version: 3,
  name: 'DEM · Браузер',
  description: 'Подключение одной выбранной вкладки к локальному приложению DEM.',
  version: '1.2.0',
  permissions: ['activeTab', 'scripting'],
  host_permissions: ['http://127.0.0.1/*'],
  background: { service_worker: 'web-addon.js' },
  action: { default_popup: 'web-popup.html', default_title: 'Подключить вкладку к DEM' },
}
const noFollow = constants.O_NOFOLLOW || 0
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino

async function folderStat(folder) {
  const stat = await fs.lstat(folder)
  if (!stat.isDirectory()) throw new Error('Недопустимая папка расширения DEM.')
  return stat
}

function checkFile(stat, size) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size)
    throw new Error('Недопустимый файл расширения DEM.')
}

async function readFile(file, size) {
  const original = await fs.lstat(file)
  checkFile(original, size)
  const handle = await fs.open(file, constants.O_RDONLY | noFollow)
  try {
    const opened = await handle.stat()
    checkFile(opened, size)
    if (!sameFile(original, opened)) throw new Error('Файл расширения DEM заменён.')
    const bytes = await handle.readFile()
    const current = await fs.lstat(file)
    checkFile(current, size)
    if (!sameFile(opened, current)) throw new Error('Файл расширения DEM заменён.')
    return bytes
  } finally { await handle.close() }
}

const exportsInProgress = new Map()
function onceAtATime(inProgress, dir, task) {
  const key = path.resolve(dir)
  if (!inProgress.has(key)) {
    const promise = task(key).finally(() => inProgress.delete(key))
    inProgress.set(key, promise)
  }
  return inProgress.get(key)
}
async function exportFiles(dir) {
  const sources = new Map([['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')]])
  for (const file of files) sources.set(file, await fs.readFile(path.join(__dirname, file)))
  const prefix = 'DEM-Browser-'
  async function matches(folder) {
    try {
      const original = await folderStat(folder)
      if ((await fs.readdir(folder)).length !== sources.size) return false
      for (const [file, bytes] of sources) {
        const found = await readFile(path.join(folder, file), bytes.length)
        if (!bytes.equals(found)) return false
      }
      return sameFile(original, await folderStat(folder))
    } catch { return false }
  }
  for (const entry of await fs.readdir(dir)) {
    if (!entry.startsWith(prefix)) continue
    const folder = path.join(dir, entry)
    if (await matches(folder)) return folder
  }
  const folder = await fs.mkdtemp(path.join(dir, prefix))
  const original = await folderStat(folder)
  for (const [file, bytes] of sources) {
    if (!sameFile(original, await folderStat(folder))) throw new Error('Папка расширения DEM заменена.')
    await fs.writeFile(path.join(folder, file), bytes, { flag: 'wx', mode: 0o600 })
  }
  if (!(await matches(folder))) throw new Error('Папка расширения DEM заменена.')
  return folder
}
function exportExtension(dir) {
  return onceAtATime(exportsInProgress, dir, exportFiles)
}
module.exports = { exportExtension, files }

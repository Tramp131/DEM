'use strict'
// Extension sources travel in the same signed/verified app bundle as DEM.
// Chromium requires a directory on disk, including when DEM runs from ASAR.
const fs = require('node:fs/promises')
const path = require('node:path')
const files = ['web-addon.js', 'web-dom.js', 'web-popup.html', 'web-popup.css', 'web-popup.js']
const manifest = {
  manifest_version: 3,
  name: 'DEM · Браузер',
  description: 'Подключение одной выбранной вкладки к локальному приложению DEM.',
  version: '1.0.0',
  permissions: ['activeTab', 'scripting'],
  host_permissions: ['http://127.0.0.1/*'],
  background: { service_worker: 'web-addon.js' },
  action: { default_popup: 'web-popup.html', default_title: 'Подключить вкладку к DEM' },
}
async function exportExtension(dir) {
  const sources = new Map([['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')]])
  for (const file of files) sources.set(file, await fs.readFile(path.join(__dirname, file)))
  const prefix = 'DEM-Browser-'
  async function matches(folder) {
    try {
      if (!(await fs.lstat(folder)).isDirectory() || (await fs.readdir(folder)).length !== sources.size) return false
      for (const [file, bytes] of sources) {
        const name = path.join(folder, file)
        const stat = await fs.lstat(name)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length ||
            !bytes.equals(await fs.readFile(name))) return false
      }
      return true
    } catch { return false }
  }
  for (const entry of await fs.readdir(dir)) {
    if (!entry.startsWith(prefix)) continue
    const folder = path.join(dir, entry)
    if (await matches(folder)) return folder
  }
  const folder = await fs.mkdtemp(path.join(dir, prefix))
  for (const [file, bytes] of sources)
    await fs.writeFile(path.join(folder, file), bytes, { flag: 'wx', mode: 0o600 })
  return folder
}
module.exports = { exportExtension, files }

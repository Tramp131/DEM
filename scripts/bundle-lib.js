'use strict'
// Формат пакета обновления: gzip(JSON {format, version, files: {путь: base64}}).
// Пакет содержит только код приложения без Electron и bootstrap.js.
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')

const root = path.join(__dirname, '..')
const top = /^(?!bootstrap\.js$)[\w.-]+\.(js|css|html)$|^(icon\.png|mark\.svg|package\.json)$/

function list(dir = root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  // Installer staging and update packs share these exact-name exclusions.
  const excluded = new Set((pkg.build?.files || [])
    .filter(name => /^![\w.-]+$/.test(name)).map(name => name.slice(1)))
  const files = fs.readdirSync(dir).filter(f => top.test(f) && !excluded.has(f))
  const vendor = path.join(dir, 'vendor')
  if (fs.existsSync(vendor))
    for (const f of fs.readdirSync(vendor)) files.push('vendor/' + f)
  return files.sort()
}
function pack(dir = root) {
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json')))
  const files = {}
  for (const f of list(dir))
    files[f] = fs.readFileSync(path.join(dir, f)).toString('base64')
  const data = zlib.gzipSync(JSON.stringify({ format: 1, version, files }), {
    level: 9,
  })
  return { version, data }
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
module.exports = { list, pack, sha256 }

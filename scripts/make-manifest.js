'use strict'
// node scripts/make-manifest.js <bundle.json.gz> <latest.json> [notes.md]
const fs = require('node:fs')
const path = require('node:path')
const { sha256 } = require('./bundle-lib')
const [bundle, out, notesFile] = process.argv.slice(2)
if (!bundle || !out) throw Error('Нужны пакет и путь к latest.json')
const pkg = require('../package.json')
const data = fs.readFileSync(bundle)
const manifest = {
  version: pkg.version,
  electron: pkg.devDependencies.electron,
  notes: notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').slice(0, 4000) : '',
  bundle: { file: path.basename(bundle), size: data.length, sha256: sha256(data) },
  releaseUrl: `https://github.com/${pkg.repository}/releases/tag/v${pkg.version}`,
}
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n')
console.log(`latest.json: ${manifest.version}`)

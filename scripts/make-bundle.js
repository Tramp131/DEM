'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { pack, sha256 } = require('./bundle-lib')
const out = process.argv[2]
if (!out) throw Error('Использование: node scripts/make-bundle.js <папка>')
const { version, data } = pack()
fs.mkdirSync(out, { recursive: true })
const file = path.join(out, `app-${version}.json.gz`)
fs.writeFileSync(file, data)
console.log(`${file} ${data.length} байт sha256=${sha256(data)}`)

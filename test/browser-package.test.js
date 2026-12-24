'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { list, pack } = require('../scripts/bundle-lib')
const root = path.resolve(__dirname, '..')
const retired = ['web-addon.js','web-popup.html','web-popup.css','web-popup.js','web-install.js','web-bridge.js','web-ui.js']
const runtime = ['web-dom.js','web-browser.js','web-session.js','web-agent.js','web-intent.js']

test('installer files exclude the retired extension and retain Chromium runtime', () => {
  const { build } = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
  for (const name of retired) assert.ok(build.files.includes('!' + name), name)
  for (const name of runtime) assert.ok(!build.files.includes('!' + name), name)
})

test('update bundle excludes extension files and preserves Chromium files and vendor assets', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dem-browser-package-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  const pkg = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'))
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(pkg))
  for (const name of [...retired,...runtime,'bootstrap.js','main.js','index.html'])
    fs.writeFileSync(path.join(dir,name),'synthetic')
  fs.mkdirSync(path.join(dir,'vendor'))
  fs.writeFileSync(path.join(dir,'vendor','license.txt'),'license')
  const names = list(dir)
  const bundled = JSON.parse(zlib.gunzipSync(pack(dir).data)).files
  for (const name of retired) {
    assert.ok(!names.includes(name),name)
    assert.ok(!Object.hasOwn(bundled,name),name)
  }
  for (const name of [...runtime,'main.js','index.html','package.json','vendor/license.txt']) {
    assert.ok(names.includes(name),name)
    assert.ok(Object.hasOwn(bundled,name),name)
  }
  assert.ok(!names.includes('bootstrap.js'))
})

test('Windows staging reads the shared exact-name exclusion list before copying', () => {
  const workflow = fs.readFileSync(path.join(root,'.github/workflows/release.yml'),'utf8')
  // Get-ChildItem enumerates the contents of vendor instead of copying the directory.
  assert.match(workflow,/Get-Item -Path .*'vendor' \|/)
  assert.match(workflow,/ConvertFrom-Json\)\.build\.files/)
  assert.match(workflow,/Where-Object \{ \$excluded -notcontains \$_\.Name \}/)
  assert.match(workflow,/Copy-Item -Destination \$app -Recurse/)
})

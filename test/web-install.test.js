'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const { exportExtension, files }=require('../web-install')

function profile(t) {
  const dir=fs.mkdtempSync(path.join(__dirname,'dem-addon-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('a complete, reusable extension is available without broad host or tabs access',async t=>{
  const dir=profile(t)
  const folder=await exportExtension(dir)
  assert.equal(await exportExtension(dir),folder)
  const manifest=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json')))
  assert.equal(manifest.manifest_version,3)
  assert.equal(manifest.version,'1.2.0')
  assert.equal(manifest.description,'Подключение одной выбранной вкладки к локальному приложению DEM.')
  assert.deepEqual(manifest.permissions,['activeTab','scripting'])
  assert.deepEqual(manifest.host_permissions,['http://127.0.0.1/*'])
  assert.equal(manifest.content_scripts,undefined)
  assert.ok(files.includes(manifest.action.default_popup))
  assert.ok(files.includes(manifest.background.service_worker))
  assert.deepEqual(files,['web-addon.js','web-dom.js','web-popup.html','web-popup.css','web-popup.js'])
  assert.deepEqual(fs.readdirSync(folder).sort(),['manifest.json',...files].sort())
  assert.deepEqual(fs.readdirSync(dir),[path.basename(folder)])
  assert.equal(require('../web-install').installationSecret,undefined)
  const bundled=require('../scripts/bundle-lib').list()
  for (const retired of ['web-addon.js','web-popup.html','web-popup.css','web-popup.js','web-install.js','web-bridge.js','web-ui.js'])
    assert.ok(!bundled.includes(retired),retired)
  for (const file of files) {
    assert.equal(bundled.includes(file),file === 'web-dom.js')
    assert.ok(fs.readFileSync(path.join(__dirname,'..',file)).equals(fs.readFileSync(path.join(folder,file))))
  }
  fs.writeFileSync(path.join(folder,'web-dom.js'),'changed')
  const replacement=await exportExtension(dir)
  assert.notEqual(replacement,folder)
  assert.equal(fs.readFileSync(path.join(folder,'web-dom.js'),'utf8'),'changed')
})

test('concurrent exports reuse the same extension without a permanent installation secret',async t=>{
  const dir=profile(t)
  const [first,second]=await Promise.all([exportExtension(dir),exportExtension(dir)])
  assert.equal(first,second)
  assert.deepEqual(fs.readdirSync(dir),[path.basename(first)])
  assert.equal(fs.existsSync(path.join(first,'dem-install.json')),false)
})

test('exported source links are rejected for reuse',async t=>{
  const dir=profile(t)
  const initial=await exportExtension(dir)
  const exported=path.join(initial,'web-dom.js')
  const target=path.join(profile(t),'target')
  fs.linkSync(exported,target)
  const replacement=await exportExtension(dir)
  assert.notEqual(replacement,initial)
  if (process.platform !== 'win32') {
    const next=path.join(replacement,'web-dom.js')
    fs.unlinkSync(next)
    fs.symlinkSync(target,next)
    assert.notEqual(await exportExtension(dir),replacement)
  }
})

test('the extension worker and popup support selected tabs without Alice integration',()=>{
  const addon=fs.readFileSync(path.join(__dirname,'..','web-addon.js'),'utf8')
  assert.match(addon,/importScripts\('web-dom.js'\)/)
  assert.doesNotMatch(addon,/web-alice/)
  const popup=fs.readFileSync(path.join(__dirname,'..','web-popup.html'),'utf8')
  assert.match(popup,/В DEM нажмите «Браузер», получите код подключения и вставьте его сюда\./)
  assert.doesNotMatch(popup,/Алис/)
})

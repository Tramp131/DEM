'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const { fflate } = require('../vendor/office')
const { createLocalEditor, assetsFor, workSize } = require('../studio-flux')

test('each supported FLUX build has a fixed archive and checksums for all model parts',()=>{
  for (const host of ['darwin-arm64','linux-x64','win32-x64']) {
    const files = assetsFor(host)
    assert.equal(files.length,4)
    for (const a of files) {
      assert.match(a.url,/^https:\/\/(github\.com|huggingface\.co)\//)
      assert.doesNotMatch(a.url,/\/main\//)
      assert.match(a.sha256,/^[a-f0-9]{64}$/)
      assert.ok(a.size > 1e6)
      assert.equal(path.basename(a.name),a.name)
    }
  }
  assert.equal(assetsFor('darwin-x64'),null)
  assert.equal(assetsFor('darwin-arm64','15.6.1'),null)
  assert.ok(assetsFor('darwin-arm64','26.0'))
})

test('inference dimensions respect the memory budget and aspect ratio',()=>{
  const sizes = [8,16,32].map(gb => workSize({width:721,height:1280},gb))
  for (const {width,height} of sizes) {
    assert.equal((width|height)%16,0)
    assert.ok(Math.abs(width/height-721/1280)<.025)
    assert.ok(width*height<=1100000)
  }
  assert.ok(sizes[0].width<sizes[2].width)
  assert.throws(()=>workSize({width:30,height:3000},8))
})

// Minimal header for deterministic renderer and child-process stubs.
function png(width,height) {
  const b=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1kAAAAASUVORK5CYII=', 'base64')
  b.writeUInt32BE(width,16)
  b.writeUInt32BE(height,20)
  return b
}
async function fixture(t,action) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'dem-flux-test-'))
  t.after(()=>fs.rm(dir,{force:true,recursive:true}))
  const archive = fflate.zipSync({'sd-cli':Buffer.of(1),'../escaped':Buffer.of(1),'sd-server':Buffer.of(1)})
  const assets = []
  for (const [i,bytes] of [archive,Buffer.of(1),Buffer.of(2),Buffer.of(3)].entries()) {
    const name='test'+i
    assets.push({name, size:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')})
    await fs.writeFile(path.join(dir,name),bytes)
  }
  const controller = new AbortController()
  const messages = []
  const edit = createLocalEditor({dir, assets, host:'darwin-arm64',
    confirm:()=>assert.fail('offline must not request installation'), progress:text=>messages.push(text),
    render:async (_,p)=>'data:image/png;base64,'+png(p.width,p.height).toString('base64'),
    spawn:(exe,args,options)=>action({exe,args,options,controller})})
  return {edit:(text)=>edit(png(720,1280),text,controller.signal),messages}
}

test('FLUX uses a single reference, isolated files and no shell, and cleans up after completion',async t=>{
  let job
  const prompt = 'Замени фон на пляж. --foo "hello" $(echo test)'
  const {edit,messages} = await fixture(t,({exe,args,options})=>{
    job=options.cwd
    assert.equal(path.dirname(exe),job)
    assert.equal(options.shell,false)
    assert.ok(!args.join(' ').includes('echo'))
    assert.ok(args.includes('--disable-image-metadata'))
    const value=key=>{assert.ok(args.includes(key));return args[args.indexOf(key)+1]}
    const child=new EventEmitter()
    child.stdout = new PassThrough()
    setImmediate(async()=>{
      child.stdout.write('private test text [I] sampling started: method=euler, steps=4\n')
      child.stdout.write('  |=======>   | 2/4 - 15.0s/it\r')
      assert.equal(await fs.readFile(path.resolve(job,value('--prompt-file')),'utf8'),prompt)
      assert.ok((await fs.stat(path.resolve(job,value('-r')))).size>0)
      await assert.rejects(fs.stat(path.join(job,'sd-server')))
      await fs.writeFile(path.resolve(job,value('-o')),png(Number(value('-W')),Number(value('-H'))))
      child.emit('close',0)
    })
    return child
  })
  assert.ok(Buffer.isBuffer(await edit(prompt)))
  assert.ok(messages.some(text=>text.includes('2 из 4')))
  assert.ok(!messages.join(' ').includes('private test text'))
  await assert.rejects(fs.stat(job))
})

test('cancellation stops the local process and removes the working files',async t=>{
  let job,killed=false
  const {edit}=await fixture(t,({options,controller})=>{
    job=options.cwd
    const child=new EventEmitter()
    child.kill=()=>{ killed=true;setImmediate(()=>child.emit('close',null,'SIGTERM')) }
    setImmediate(()=>controller.abort())
    return child
  })
  await assert.rejects(edit('test'))
  assert.ok(killed)
  await assert.rejects(fs.stat(job))
})

test('wrong dimensions and failed native execution cannot create versions',async t=>{
  for (const code of [0,1]) {
    const {edit}=await fixture(t,({args,options})=>{
      const child=new EventEmitter()
      setImmediate(async()=>{
        await fs.writeFile(path.resolve(options.cwd,args[args.indexOf('-o')+1]),png(10,11))
        child.emit('close',code)
      })
      return child
    })
    await assert.rejects(edit('test'))
  }
})

test('invalid input cannot trigger a model installation or subprocess',async()=>{
  let called=false
  const edit=createLocalEditor({host:'linux-x64',confirm:async()=>{called=true;return false},
    progress:()=>{called=true},spawn:()=>{called=true}})
  for(const prompt of ['', 'a'.repeat(2001), 'x\0y'])
    await assert.rejects(edit(png(200,300),prompt,new AbortController().signal),/2 000/)
  await assert.rejects(edit(png(31,35),'панорама',new AbortController().signal),/64/)
  assert.equal(called,false)
})

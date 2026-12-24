'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { ensureAssets } = require('../studio-model-cache')

function asset(name, data) {
  return {name, url:'https://models.invalid/' + name, size:data.length,
    sha256:createHash('sha256').update(data).digest('hex')}
}
const model = asset('model.bin','abcdefgh')
const config = asset('config.json','{}')

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'dem-cache-'))
  t.after(() => fs.rm(dir,{recursive:true,force:true}))
  const approvals = [], messages = [], requests = []
  const checked = new Map()
  const controller = new AbortController()
  const run = (respond, options = {}) => ensureAssets({
    dir, checked, assets:[model], signal:controller.signal,
    confirm:async bytes => { approvals.push(bytes); return true },
    progress:text => messages.push(text),
    request:async (url,{signal,headers}) => {
      requests.push({url, range:new Headers(headers).get('range')})
      return respond(url,signal)
    }, ...options,
  })
  const file = (suffix='') => path.join(dir, model.name + suffix)
  return {dir,run,approvals,messages,requests,controller,file}
}

test('cache asks once for all missing assets and verifies cached bytes offline',async t=>{
  const {dir,run,approvals,messages,requests,file}=await fixture(t)
  const download=()=>run(url=>new Response(url===model.url?'abcdefgh':'{}'),{assets:[model,config]})
  await download()
  assert.deepEqual(approvals,[model.size+config.size])
  assert.equal(requests.length,2)
  assert.ok(messages.length && messages.every(text=>typeof text==='string'))
  assert.equal(await fs.readFile(file(),'utf8'),'abcdefgh')
  assert.equal(await fs.readFile(path.join(dir,config.name),'utf8'),'{}')
  await download()
  assert.equal(approvals.length,1)
  assert.equal(requests.length,2)
  // Same size, incorrect SHA-256. A size-only cache hit would hide corruption.
  await fs.writeFile(file(),'abcDefgh')
  await download()
  assert.deepEqual(approvals,[model.size+config.size,model.size])
  assert.deepEqual(requests.slice(2).map(x=>x.url),[model.url])
  assert.equal(await fs.readFile(file(),'utf8'),'abcdefgh')
})

test('declining download prevents all requests and leaves no installed file',async t=>{
  const {run,requests,file}=await fixture(t)
  let asked=0
  await assert.rejects(run(()=>new Response('abcdefgh'),{confirm:async()=>{asked++;return false}}))
  assert.equal(asked,1)
  assert.deepEqual(requests,[])
  await assert.rejects(fs.stat(file()),{code:'ENOENT'})
})

test('a truncated response leaves a partial file and a 206 response resumes at its byte offset',async t=>{
  const {run,requests,file}=await fixture(t)
  await assert.rejects(run(()=>new Response('abc',{headers:{'Content-Length':'8'}})))
  await assert.rejects(fs.stat(file()),{code:'ENOENT'})
  assert.equal(await fs.readFile(file('.part'),'utf8'),'abc')
  await run(()=>new Response('defgh',{status:206,headers:{'Content-Range':'bytes 3-7/8','Content-Length':'5'}}))
  assert.equal(requests.at(-1).range,'bytes=3-')
  assert.equal(await fs.readFile(file(),'utf8'),'abcdefgh')
  await assert.rejects(fs.stat(file('.part')),{code:'ENOENT'})
})

test('a mismatched Content-Range cannot be appended to the cached prefix',async t=>{
  const {run,file}=await fixture(t)
  await fs.writeFile(file('.part'),'abc')
  await assert.rejects(run(()=>new Response('defgh',{status:206,headers:{'Content-Range':'bytes 2-6/8'}})))
  assert.equal(await fs.readFile(file('.part'),'utf8'),'abc')
  await assert.rejects(fs.stat(file()),{code:'ENOENT'})
})

test('a server ignoring Range replaces the partial file with its full response',async t=>{
  const {run,requests,file}=await fixture(t)
  await fs.writeFile(file('.part'),'abc')
  await run(()=>new Response('abcdefgh'))
  assert.equal(requests[0].range,'bytes=3-')
  assert.equal(await fs.readFile(file(),'utf8'),'abcdefgh')
})

for (const [reason,data] of [['incorrect digest','abcdefgX'],['oversized body','abcdefghXYZ']]) {
  test(reason+' cannot be installed and a fresh attempt succeeds',async t=>{
    const {run,file}=await fixture(t)
    await assert.rejects(run(()=>new Response(data)))
    await assert.rejects(fs.stat(file()),{code:'ENOENT'})
    await run(()=>new Response('abcdefgh'))
    assert.equal(await fs.readFile(file(),'utf8'),'abcdefgh')
  })
}

test('cancellation reaches the pending request and prevents installation',async t=>{
  const {run,file,controller,requests}=await fixture(t)
  let aborted=false
  await assert.rejects(run((_,signal)=>{
    controller.abort()
    aborted=signal.aborted
    return new Response('abcdefgh')
  }))
  assert.equal(requests.length,1)
  assert.equal(aborted,true)
  await assert.rejects(fs.stat(file()),{code:'ENOENT'})
})

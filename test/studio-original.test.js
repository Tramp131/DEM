'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const dns = require('node:dns')
const https = require('node:https')
const { downloadOriginal } = require('../studio-original')

const source = 'https://photos.example.org/original.png?size=full&signature=private'
const png = require('node:fs').readFileSync(require.resolve('../icon.png'))
const limit = 16 * 1024 * 1024
function response({status=200, headers={}, parts=[png]}={}) {
  return Object.assign(Readable.from(parts), {
    statusCode:status, headers:{'content-type':'image/png', ...headers},
  })
}
function transport(t, serve, addresses = ['93.184.216.34']) {
  const calls = []
  t.mock.method(dns,'lookup',(host,opts,done)=>{
    assert.equal(opts.all,true)
    done(null,addresses.map(address=>({address,family:address.includes(':')?6:4})))
  })
  t.mock.method(https,'get',(url,options,resolve)=>{
    const req = new EventEmitter()
    process.nextTick(()=>{
      // Exercise the lookup used by the socket, including across redirects.
      options.lookup(url.hostname, {all:true}, (err, endpoints)=>{
        if (err) return req.emit('error',err)
        calls.push({url,options,endpoints})
        resolve(serve(calls.length))
      })
    })
    return req
  })
  return calls
}

test('original uses the full signed URL, a fresh connection, no credentials and no referrer', async t=>{
  const calls=transport(t,n=>n===1 ? response({status:302, headers:{location:'https://cdn.example.org/path.png?x=3'}}) : response())
  assert.deepEqual(await downloadOriginal(source),png)
  assert.deepEqual(calls.map(c=>c.url.href),[source,'https://cdn.example.org/path.png?x=3'])
  for (const {options,endpoints} of calls) {
    assert.equal(options.agent,false)
    assert.equal(options.signal.aborted,false)
    assert.deepEqual(endpoints,[{address:'93.184.216.34',family:4}])
    assert.doesNotMatch(JSON.stringify(options.headers),/cookie|authorization|referer|private/i)
  }
})
test('untrusted destinations cannot be reached directly or through a redirect', async t=>{
  let dest
  const calls=transport(t,()=>response({status:301,headers:{location:dest}}))
  for (dest of ['file:///tmp/x','https://127.0.0.1/x','https://localhost/x','https://[::1]/x',
    'https://host.local/a','https://u:p@site.com/x','https://site.com:8080/a',
    'https://upload.wikimedia.org/file.jpg','https://avatars.mds.yandex.net/i?id=123&n=13']) {
    const n=calls.length
    await assert.rejects(downloadOriginal(dest))
    assert.equal(calls.length,n)
    await assert.rejects(downloadOriginal(source))
    assert.equal(calls.length,n+1)
  }
  dest='http://photos.example.org/less-secure.png'
  await assert.rejects(downloadOriginal(source))
  dest=source
  const n=calls.length
  await assert.rejects(downloadOriginal(source))
  assert.ok(calls.length-n<=4)
})
test('socket lookup refuses private, reserved, mapped and mixed public/private addresses', async t=>{
  const ips=['93.184.216.34']
  const calls=transport(t,()=>response(),ips)
  for(const ip of ['127.1.2.3','10.1.1.1','169.254.169.254','192.168.1.1','100.64.0.1',
    '192.0.2.1','0.0.0.0','::1','::ffff:7f00:1','fe80::a','fd00::1','2001:db8::1']){
    ips[1]=ip
    await assert.rejects(downloadOriginal(source))
  }
  assert.equal(calls.length,0)
})
test('rejects partial, disguised, invalid, oversized and cancelled originals', async t=>{
  let result
  const calls=transport(t,()=>result)
  for(const options of [{status:206},{status:403},{headers:{'content-type':'text/html'}},
    {headers:{'content-type':'image/jpeg'}},{headers:{'content-length':String(limit+1)}},
    {headers:{'content-type':'application/octet-stream'},parts:[Buffer.from('<html>')]},
    {parts:[Buffer.from('not a PNG')]},{parts:[Buffer.alloc(limit),Buffer.of(1)]}]) {
    result=response(options)
    await assert.rejects(downloadOriginal(source))
    assert.ok(result.destroyed)
  }
  const n=calls.length
  await assert.rejects(downloadOriginal(source,AbortSignal.abort()),{name:'AbortError'})
  assert.equal(calls.length,n)
})

test('originals above the thumbnail limit preserve every byte, including PNG metadata', async t=>{
  const chunk=Buffer.concat([Buffer.from('tEXtCaption\0'),Buffer.alloc(6*1024*1024,65)])
  const size=Buffer.alloc(4), crc=Buffer.alloc(4)
  size.writeUInt32BE(chunk.length-4)
  crc.writeUInt32BE(require('node:zlib').crc32(chunk))
  const parts=[png.subarray(0,-12),size,chunk,crc,png.subarray(-12)]
  transport(t,()=>response({parts,headers:{'content-type':'application/octet-stream'}}))
  const original=await downloadOriginal(source)
  assert.ok(original.equals(Buffer.concat(parts)))
})

test('cancellation while reading an original discards the partial body',async t=>{
  const stop = new AbortController()
  async function* parts() {
    yield png.subarray(0,40)
    stop.abort()
    yield png.subarray(40)
  }
  const stream=response({parts:parts()})
  transport(t,()=>stream)
  await assert.rejects(downloadOriginal(source,stop.signal),{name:'AbortError'})
  assert.equal(stream.destroyed,true)
})

'use strict'

const dns = require('node:dns')
const https = require('node:https')
const { BlockList, isIP } = require('node:net')
const { imageInfo } = require('./images')

const MAX_BYTES = 16 * 1024 * 1024
const invalid = () => Error('Оригинал изображения недоступен.')

// Validate both the search result and every redirect. A legacy HTTP result
// can be tried over HTTPS, but a publisher cannot redirect to plaintext.
function publisherUrl(value, base) {
  if (typeof value !== 'string' || !value || value.length > 2048 ||
      /[\\\p{Cc}\p{Cf}]|%(?:0[ad]|00)/iu.test(value)) throw invalid()
  const url = new URL(value, base)
  const host = url.hostname.replace(/\.$/, '')
  if (!base && url.protocol === 'http:') url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !host.includes('.') || isIP(host) || !/^[a-z0-9.-]+$/.test(host) ||
      /\.(?:localhost|local|lan|home|internal|onion|arpa)$/i.test(host) ||
      /(?:^|\.)(?:wikimedia\.org|wikipedia\.org|wikimedia\.com|wikimediafoundation\.org)$/i.test(host) ||
      /\/wikipedia\/commons\//i.test(url.pathname) ||
      (host === 'avatars.mds.yandex.net' && url.pathname === '/i')) throw invalid()
  url.hash = ''
  return url
}

// Filter the actual answers used by the socket, not a preliminary DNS check.
// A fresh connection per hop prevents reuse outside this policy.
const reserved = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24],
  ['192.88.99.0',24], ['192.168.0.0',16], ['198.18.0.0',15], ['198.51.100.0',24],
  ['203.0.113.0',24], ['224.0.0.0',3],
]) reserved.addSubnet(prefix,bits)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::',3,'ipv6')
for (const [prefix,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])
  reserved.addSubnet(prefix,bits,'ipv6')
function publicAddress({address,family}) {
  if (![4,6].includes(family) || isIP(address) !== family) return false
  return family === 4 ? !reserved.check(address) :
    globalV6.check(address,'ipv6') && !reserved.check(address,'ipv6')
}
function lookup(host, options, done) {
  dns.lookup(host,{all:true},(error,addresses)=>{
    if (error || !addresses.length || !addresses.every(publicAddress)) return done(invalid())
    if (options.all) return done(null,addresses)
    done(null,addresses[0].address,addresses[0].family)
  })
}

async function downloadOriginal(value, signal) {
  const timeout = AbortSignal.timeout(15000)
  const request = signal ? AbortSignal.any([signal,timeout]) : timeout
  let url = publisherUrl(value)
  for (let hop=0; hop<=3; hop++) {
    request.throwIfAborted()
    const response = await new Promise((resolve,reject) => {
      https.get(url, {
        agent:false, lookup, signal:request,
        headers:{Accept:'image/jpeg, image/png, image/webp', 'Accept-Encoding':'identity'},
      },resolve).once('error',reject)
    })
    try {
      if ([301,302,303,307,308].includes(response.statusCode)) {
        url = publisherUrl(response.headers.location,url)
        continue
      }
      const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase()
      const mime = type === 'image/jpg' ? 'image/jpeg' : type
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_BYTES ||
          !['image/png','image/jpeg','image/webp','application/octet-stream'].includes(mime)) throw invalid()
      const chunks = []
      let length = 0
      for await (const chunk of response) {
        request.throwIfAborted()
        length += chunk.length
        if (length > MAX_BYTES) throw invalid()
        chunks.push(chunk)
      }
      const bytes = Buffer.concat(chunks,length)
      const actual = imageInfo(bytes)
      if (mime !== 'application/octet-stream' && actual.mime !== mime) throw invalid()
      return bytes
    } finally { response.destroy() }
  }
  throw invalid()
}

module.exports = { publisherUrl, downloadOriginal }

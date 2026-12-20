'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const images = require('../images')
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1kAAAAASUVORK5CYII=', 'base64')
function png(w, h) {
  const b = Buffer.from(pixel)
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20)
  return b
}
const profile = { type: 'openai', url: 'https://example.test/v1', key: 'secret-for-test', model: 'gpt-image-1' }

test('imageInfo identifies dimensions and rejects unsupported, truncated or oversized images', () => {
  assert.deepEqual(images.imageInfo(pixel), { mime: 'image/png', width: 1, height: 1 })
  const jpeg = Buffer.from([255,216,255,192,0,11,8,0,3,0,5,1,1,17,0,255,218,0,8,1,1,0,0,63,0,0,255,217])
  assert.deepEqual(images.imageInfo(jpeg), { mime: 'image/jpeg', width: 5, height: 3 })
  const webp = Buffer.from('5249464616000000574542505650384c090000002f040000000000000000', 'hex')
  assert.deepEqual(images.imageInfo(webp), { mime: 'image/webp', width: 5, height: 1 })
  for (const b of [Buffer.from('<svg/>'), pixel.subarray(0, 25), png(0, 2), png(16385, 1), png(6000, 6000), Buffer.alloc(16 * 1024 * 1024 + 1)])
    assert.throws(() => images.imageInfo(b))
})

test('transformImage validates before rendering and preserves proportional resize after rotation', async () => {
  let calls = 0
  const render = async (fn, arg) => {
    calls++
    const draws = [], canvases = [], encoded = []
    class Image {
      set src(value) { this.naturalWidth = 100; this.naturalHeight = 60; queueMicrotask(() => this.onload()) }
    }
    const document = { createElement() {
      const canvas = { width: 0, height: 0, getContext() { return { drawImage(...a) { draws.push(a.slice(1)) }, translate() {}, rotate() {}, scale() {}, fillRect() {} } }, toDataURL(mime) { encoded.push([this.width, this.height]); assert.equal(mime, 'image/png'); return 'data:image/png;base64,' + png(this.width, this.height).toString('base64') } }
      canvases.push(canvas); return canvas
    } }
    const result = await vm.runInNewContext('(' + fn.toString() + ')', { Image, document, queueMicrotask, Error })(arg)
    assert.deepEqual(Array.from(draws[0]), [10, 5, 80, 40, 0, 0, 80, 40])
    assert.deepEqual(encoded, [[20, 40]])
    return result
  }
  const output = await images.transformImage(png(100, 60), { crop: { x: 10, y: 5, width: 80, height: 40 }, rotate: 90, flip: 'horizontal', width: 20 }, render)
  assert.deepEqual(images.imageInfo(output), { mime: 'image/png', width: 20, height: 40 })
  for (const options of [{ crop: { x: 90, y: 0, width: 20, height: 1 } }, { width: 20000 }, { width: 0 }, { rotate: 13 }, { quality: NaN }, { quality: 2 }, { flip: 'both' }, { format: 'svg' }, { unexpected: true }])
    await assert.rejects(images.transformImage(png(100, 60), options, render))
  assert.equal(calls, 1)
})

test('vision uses provider-specific image payloads and endpoint normalization', async (t) => {
  const fixtures = [
    ['openai', '/v1/chat/completions', { choices: [{ message: { content: 'Read text' } }] }],
    ['ollama', '/api/chat', { message: { content: 'Read text' } }],
    ['anthropic', '/v1/messages', { content: [{ type: 'text', text: 'Read text' }] }],
    ['responses', '/v1/responses', { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Read text' }] }] }],
  ]
  for (const [type, path, response] of fixtures) {
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      assert.equal(url, (type === 'responses' ? 'https://api.openai.com' : 'https://example.test') + path)
      assert.equal(opts.redirect, 'error')
      const body = JSON.parse(opts.body)
      assert.equal(body.model, 'vision-test')
      assert.equal(JSON.stringify(body).includes(pixel.toString('base64')), true)
      if (type === 'ollama') { assert.equal(body.stream, false); assert.deepEqual(body.messages[0].images, [pixel.toString('base64')]) }
      if (type === 'openai') assert.equal(body.messages[0].content[1].image_url.url.startsWith('data:image/png;base64,'), true)
      if (type === 'anthropic') { assert.equal(opts.headers['x-api-key'], profile.key); assert.equal(body.messages[0].content[1].source.media_type, 'image/png') }
      if (type === 'responses') assert.equal(body.input[0].content[1].type, 'input_image')
      return Response.json(response)
    })
    assert.equal(await images.describeImage({ ...profile, type, url: (type === 'responses' ? 'https://api.openai.com' : 'https://example.test') + (type === 'ollama' ? '/api' : '/v1'), model: 'vision-test' }, pixel, 'Read this'), 'Read text')
    t.mock.restoreAll()
  }
})

test('image generation handles GPT Image base64, legacy compatible APIs and multipart edits', async (t) => {
  let step = 0
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers.Authorization, 'Bearer ' + profile.key)
    if (step === 2) {
      assert.equal(url, profile.url + '/images/edits')
      assert.ok(opts.body instanceof FormData)
      assert.equal(opts.body.get('image').type, 'image/png')
      assert.equal(opts.body.get('model'), 'gpt-image-1')
      assert.equal(opts.body.has('response_format'), false)
    } else {
      assert.equal(url, profile.url + '/images/generations')
      const body = JSON.parse(opts.body)
      assert.equal(body.prompt, 'Draw')
      assert.equal(body.n, 1)
      assert.equal(body.response_format, step === 0 ? undefined : 'b64_json')
    }
    step++
    return Response.json({ data: [{ b64_json: pixel.toString('base64') }] })
  })
  assert.deepEqual(await images.generateImage(profile, 'Draw', null), pixel)
  assert.deepEqual(await images.generateImage({ ...profile, model: 'compatible-model' }, 'Draw', null), pixel)
  assert.deepEqual(await images.generateImage(profile, 'Draw', pixel), pixel)
})

test('generation refuses remote URLs, malformed base64 and invalid decoded images', async (t) => {
  let calls = 0
  const replies = [{ url: 'https://other.test/image.png' }, { b64_json: '???' }, { b64_json: Buffer.from('<svg/>').toString('base64') }]
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ data: [replies.shift()] }) })
  for (let i = 0; i < 3; i++) await assert.rejects(images.generateImage(profile, 'Draw', null))
  assert.equal(calls, 3)
})

test('requests reject bad profiles, oversized responses, redirects and cancellation without exposing keys', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: { message: profile.key } }, { status: 400 }) })
  for (const p of [{ ...profile, url: 'file:///tmp/x' }, { ...profile, url: 'https://user:pass@example.test' }, { ...profile, type: 'unknown' }])
    await assert.rejects(images.describeImage(p, pixel, 'Read'))
  await assert.rejects(images.describeImage(profile, pixel, 'Read', AbortSignal.abort()), /остановлен/)
  assert.equal(calls, 0)
  await assert.rejects(images.generateImage(profile, 'Draw', null), e => !e.message.includes(profile.key) && /400/.test(e.message))
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { headers: { 'Content-Length': String(32 * 1024 * 1024) } }))
  await assert.rejects(images.generateImage(profile, 'Draw', null), /размер|лимит/i)
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, redirected: true }))
  await assert.rejects(images.generateImage(profile, 'Draw', null), /перенаправ/i)
})

test('transform rejects explicit malformed crop instead of silently ignoring it', async () => {
  for (const crop of [null, false, 0, 'crop'])
    await assert.rejects(images.transformImage(pixel, { crop }, async () => 'data:image/png;base64,' + pixel.toString('base64')))
})

test('response stream is bounded without trusting Content-Length', async (t) => {
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)) },
    cancel() { cancelled = true },
  })))
  await assert.rejects(images.generateImage(profile, 'Draw', null), /размер/)
  assert.equal(cancelled, true)
})

test('provider errors and fetch failures never expose credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('Failed ' + profile.key) })
  await assert.rejects(images.generateImage(profile, 'Draw', null), e => !e.message.includes(profile.key))
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })
    queueMicrotask(() => controller.abort())
  }))
  const controller = new AbortController()
  await assert.rejects(images.describeImage(profile, pixel, 'Read', controller.signal), /остановлен/)
})

test('credentials require TLS outside loopback and responses stay on the official origin', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ choices: [{ message: { content: 'ok' } }] }) })
  await assert.rejects(images.describeImage({ ...profile, url: 'http://example.test/v1' }, pixel, 'Read'))
  await assert.rejects(images.describeImage({ ...profile, type: 'responses', url: 'https://other.test/v1' }, pixel, 'Read'))
  assert.equal(calls, 0)
  assert.equal(await images.describeImage({ ...profile, url: 'http://127.0.0.1:8000/v1' }, pixel, 'Read'), 'ok')
})

test('isolated renderer rejects arbitrary functions and closes windows on success and cancellation', async () => {
  const { EventEmitter } = require('node:events')
  const { createRenderer } = require('../studio-render')
  const windows = []
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.dead = false
      this.webContents = new EventEmitter()
      this.webContents.session = { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }
      this.webContents.setWindowOpenHandler = () => {}
      this.webContents.executeJavaScript = async () => 'rendered'
      windows.push(this)
    }
    async loadFile() {}
    isDestroyed() { return this.dead }
    destroy() { this.dead = true }
  }
  const renderer = createRenderer(BrowserWindow)
  await assert.rejects(renderer.render(() => 1, {}), /доверенн/)
  assert.equal(windows.length, 0)
  assert.equal(await renderer.render(images.renderImage, {}), 'rendered')
  assert.equal(windows[0].options.webPreferences.sandbox, true)
  assert.equal(windows[0].options.webPreferences.nodeIntegration, false)
  assert.equal(windows[0].dead, true)
  const controller = new AbortController()
  await assert.rejects(renderer.render(images.renderImage, {}, AbortSignal.abort()), /остановлен/)
  assert.equal(windows.length, 1)
  BrowserWindow.prototype.loadFile = () => new Promise(() => {})
  const pending = renderer.render(images.renderImage, {}, controller.signal)
  controller.abort()
  await assert.rejects(pending, /остановлен/)
  assert.equal(windows.at(-1).dead, true)
})


test('JPEG dimensions honor EXIF portrait orientations 5 through 8', () => {
  const jpeg = Buffer.from([255,216,255,192,0,11,8,0,3,0,5,1,1,17,0,255,218,0,8,1,1,0,0,63,0,0,255,217])
  for (const orientation of [1,2,3,4,5,6,7,8]) {
    const exif = Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000', 'hex')
    exif.writeUInt16LE(orientation, 24)
    const marker = Buffer.from([255,225,0,exif.length + 2])
    const bytes = Buffer.concat([jpeg.subarray(0,2), marker, exif, jpeg.subarray(2)])
    assert.deepEqual(images.imageInfo(bytes), { mime: 'image/jpeg', width: orientation >= 5 ? 3 : 5, height: orientation >= 5 ? 5 : 3 })
  }
})

test('JPEG preserves EXIF orientation when a later APP1 contains XMP', () => {
  const jpeg = Buffer.from([255,216,255,192,0,11,8,0,3,0,5,1,1,17,0,255,218,0,8,1,1,0,0,63,0,0,255,217])
  const exif = Buffer.from('4578696600004d4d002a00000008000101120003000000010006000000000000', 'hex')
  const bytes = Buffer.concat([jpeg.subarray(0,2), Buffer.from([255,225,0,exif.length + 2]), exif, Buffer.from([255,225,0,5,88,77,80]), jpeg.subarray(2)])
  assert.deepEqual(images.imageInfo(bytes), { mime: 'image/jpeg', width: 3, height: 5 })
})

test('PDF renderer uses slide page dimensions and bounds pages and embedded image resources', async () => {
  const { EventEmitter } = require('node:events')
  const { createRenderer } = require('../studio-render')
  let printed = 0, destroyed = 0
  class BrowserWindow extends EventEmitter {
    constructor() {
      super(); this.dead = false
      this.webContents = new EventEmitter()
      this.webContents.session = { webRequest: { onBeforeRequest(fn) {
        fn({ url: 'https://other.test/x' }, result => assert.equal(result.cancel, true))
      } }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }
      this.webContents.setWindowOpenHandler = fn => assert.deepEqual(fn(), { action: 'deny' })
      this.webContents.executeJavaScript = async code => { assert.equal(code.includes('printSlides'), true); return true }
      this.webContents.printToPDF = async options => { printed++; assert.deepEqual(options.pageSize, { width: 10, height: 5 }); return Buffer.from('%PDF-test') }
    }
    async loadFile() {}
    isDestroyed() { return this.dead }
    destroy() { this.dead = true; destroyed++ }
  }
  const renderer = createRenderer(BrowserWindow)
  const deck = { width: 10, height: 5, slides: [{ elements: [] }] }
  assert.equal((await renderer.pdf(deck)).toString(), '%PDF-test')
  await assert.rejects(renderer.pdf({ ...deck, slides: Array.from({ length: 41 }, () => ({ elements: [] })) }), /40/)
  await assert.rejects(renderer.pdf({ ...deck, width: 56, height: 56 }), /лимит/)
  await assert.rejects(renderer.pdf({ ...deck, slides: [{ elements: [{ type: 'image', dataUrl: 'https://example.test/x' }] }] }), /встроенные/)
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
  await renderer.pdf({ ...deck, slides: [{ elements: [{ type: 'image', dataUrl: gif }] }] })
  await assert.rejects(renderer.pdf({ ...deck, slides: [{ elements: [{ type: 'image', dataUrl: 'data:image/gif;base64,AAAA' }] }] }), /GIF/)
  assert.equal(printed, 2)
  assert.equal(destroyed, 2)
})

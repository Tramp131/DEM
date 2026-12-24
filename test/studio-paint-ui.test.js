'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function fixture({ changed = 1, save = async () => {} } = {}) {
  const calls = [], writes = [], nodes = new Map()
  const original = { data: new Uint8ClampedArray([10, 30, 50, 255]) }
  const context = {
    drawImage() {},
    getImageData: () => original,
    createImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData: image => writes.push(image.data[0])
  }
  class Element {
    set id(id) { nodes.set(id, this) }
    set innerHTML(_) { throw Error('HTML insertion') }
    setAttribute(name, value) { this[name] = String(value) }
    append() {}
    remove() { this.removed = true }
    showModal() { this.open = true }
    close() { this.open = false; this.onclose() }
    getContext() { return context }
    getBoundingClientRect() { return { left: 20, top: 10, width: 400, height: 200 } }
  }
  class Image {
    naturalWidth = 2400
    naturalHeight = 1200
    set src(_) { this.onload() }
  }
  const document = { body: new Element(), createElement: () => new Element() }
  const window = {
    demPaintPixels(image, options) {
      assert.equal(image.data[0], 10)
      calls.push(structuredClone(options))
      image.data[0] = 90
      return changed
    }
  }
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../studio-paint-ui.js'), 'utf8'),
    { window, document, Image })
  const done = window.demPaintDialog({
    dataUrl: 'data:image/png;base64,AAAA', object: '<стол>', color: '#006622', anchor: 'bottom'
  }, save)
  const get = name => nodes.get('stu-paint-' + name)
  const click = name => {
    assert.ok(!get(name).disabled)
    return get(name).onclick()
  }
  return { get, click, calls, writes, done }
}

test('preview downscales proportionally, reuses original pixels and cancels without saving', async () => {
  const f = fixture({ save: () => assert.fail('Unexpected save') })
  const canvas = f.get('canvas')
  assert.deepEqual([canvas.width, canvas.height], [1280, 640])
  assert.deepEqual(f.calls, [{ color: '#006622', tolerance: 45, anchor: 'bottom', points: [] }])
  f.click('compare')
  f.click('compare')
  assert.deepEqual(f.writes, [90, 10, 90])
  f.get('tolerance').value = '67'
  f.get('tolerance').oninput()
  assert.equal(f.calls.at(-1).tolerance, 67)
  f.click('cancel')
  assert.equal(await f.done, false)
  assert.ok(f.get('dialog').removed)
})

test('manual selection uses normalized coordinates, limits points, and can revert to automatic', async () => {
  const f = fixture({ changed: 0 })
  assert.ok(f.get('apply').disabled)
  assert.ok(f.get('exclude').disabled)
  const point = () => f.get('canvas').onclick({ clientX: 120, clientY: 160 })
  point()
  f.click('exclude')
  for (let i = 0; i < 17; i++) point()
  const { points } = f.calls.at(-1)
  assert.equal(points.length, 16)
  assert.deepEqual(points[0], { x: .25, y: .75, exclude: false })
  assert.equal(points[1].exclude, true)
  f.click('reset')
  assert.deepEqual(f.calls.at(-1).points, [])
  assert.ok(f.get('exclude').disabled)
  f.get('dialog').oncancel({ preventDefault() {} })
  assert.equal(await f.done, false)
})

test('save waits for confirmation, blocks duplicate writes and lets the user retry a failed write', async () => {
  const saves = []
  const f = fixture({ save: async options => {
    saves.push(structuredClone(options))
    if (saves.length === 1) throw Error('Нет места')
  } })
  f.get('color').value = '#ffffff'
  f.get('color').oninput()
  assert.equal(saves.length, 0)
  const first = f.click('apply')
  assert.ok(f.get('apply').disabled)
  f.get('dialog').oncancel({ preventDefault() {} })
  await first
  assert.ok(f.get('dialog').open)
  assert.match(f.get('status').textContent, /Нет места/)
  await f.click('apply')
  assert.equal(await f.done, true)
  assert.deepEqual(saves, Array(2).fill({ color: '#ffffff', tolerance: 45, points: [] }))
})

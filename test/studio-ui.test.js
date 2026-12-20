'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// Renderer scripts run in the same scope as ui.js. The bridge and DOM are the
// test boundary, as in test/ui.test.js. No Electron installation is necessary.
function fixture(items = [], profiles = [], state = {}) {
  const requests = [], writes = [], attached = [], nodes = new Map()
  class Element {
    constructor(tag) {
      this.tagName = tag
      this.children = []
      this.value = ''
      this.checked = false
      this.selected = false
      this.disabled = false
      this.hidden = false
      this.attributes = {}
      this.events = {}
    }
    set id(id) { this._id = id; nodes.set(id, this) }
    get id() { return this._id }
    set textContent(value) { this.text = String(value); this.children = [] }
    get textContent() { return (this.text || '') + this.children.map(x => x.textContent).join('') }
    set innerHTML(_) { throw Error('HTML insertion into renderer') }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.text = ''; this.children = children }
    addEventListener(name, fn) { this.events[name] = fn }
    setAttribute(name, value) { this.attributes[name] = String(value) }
    removeAttribute(name) { delete this.attributes[name] }
    showModal() { this.open = true }
    close() { this.open = false }
    focus() { this.focused = true }
    dispatchEvent() {}
    get options() { return this.children }
    get selectedOptions() { return this.options.filter(x => x.selected) }
    getContext() { return canvasContext() }
  }
  const document = { body: new Element('body'), createElement: tag => new Element(tag),
    getElementById: id => nodes.get(id) || null, querySelector: name => nodes.get(name.slice(1)) || null }
  const prompt = document.createElement('textarea'); prompt.id = 'prompt'; prompt.value = 'draft'
  document.body.append(prompt)
  const dem = { studio: async request => {
    requests.push(structuredClone(request))
    switch (request.action) {
      case 'list': return items
      case 'preview': {
        const item = items.find(x => x.id === request.id)
        if (item?.kind === 'image') return { dataUrl: 'data:image/png;base64,AAAA' }
        return { width: 10, height: 7.5, count: item?.count || 1, slide: { title: '', texts: ['<b>строка</b>'], elements: [] } }
      }
      case 'save': case 'cancel': case 'forget': return true
      default: throw Error(`Unexpected operation ${request.action}`)
    }
  } }
  const baseCall = dem.studio
  const window = { demStudioAttach: item => attached.push(item) }
  const context = vm.createContext({ window, document, dem, profiles, state,
    persist: async () => { writes.push(structuredClone(state)) }, notify() {}, confirm: () => true,
    Event: class {}, setTimeout, clearTimeout, Image: class { set src(_) { this.onload?.() } } })
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../studio-ui.js'), 'utf8'), context)
  const ui = window.demStudio
  ui.init()
  const get = id => { const el = nodes.get(id); assert.ok(el, `Missing ${id}`); return el }
  return { ui, get, dem, baseCall, requests, attached, writes, state,
    click: async id => { const el = get(id); assert.equal(el.disabled, false); return await el.onclick() } }
}
const image = { id: 'im', name: '<img>.png', kind: 'image', mime: 'image/png', size: 20, width: 100, height: 80 }
const deck = { id: 'ppt', name: 'Проект.pptx', kind: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 30, width: 10, height: 7.5, count: 2 }
const profile = { id: 'local', name: 'Local', type: 'openai', models: ['text'], model: 'text' }

function canvasContext() {
  return { fillRect() {}, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {},
    measureText(text) { return { width: text.length * 5 } }, fillText() {} }
}

test('manual slideshow creation is possible from an empty studio without a model', async () => {
  const f = fixture()
  await f.ui.open()
  f.get('stu-draft-title').value = 'First slide'
  f.get('stu-draft-body').value = 'A body'
  await f.click('stu-draft-add')
  f.get('stu-draft-title').value = 'Second slide'
  f.dem.studio = async req => {
    if (req.action === 'create') {
      f.requests.push(structuredClone(req))
      return { ...deck, id: 'created' }
    }
    return f.baseCall(req)
  }
  await f.click('stu-create')
  const create = f.requests.find(r => r.action === 'create')
  assert.deepEqual(create.slides, [{ title: 'First slide', body: 'A body' }, { title: 'Second slide' }])
  assert.ok(f.requests.some(r => r.action === 'preview' && r.id === 'created'))
})

test('local image transforms send validated options and expose original and result as versions', async () => {
  const f = fixture([image])
  await f.ui.open([image])
  f.get('stu-image-width').value = '120'
  f.get('stu-image-rotate').value = '90'
  f.get('stu-image-format').value = 'jpeg'
  f.dem.studio = async req => {
    if (req.action === 'transform') {
      f.requests.push(structuredClone(req)); return { ...image, id: 'new-im', parentId: image.id }
    }
    if (req.action === 'preview' && req.id === 'new-im') return { dataUrl: 'data:image/png;base64,AAAA' }
    return f.baseCall(req)
  }
  await f.click('stu-transform')
  assert.deepEqual(f.requests.find(r => r.action === 'transform'), { action: 'transform', id: 'im', options: { width: 120, rotate: 90, format: 'jpeg' } })
  assert.ok(f.get('stu-compare').options.some(o => o.value === 'im'))
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'new-im' })
  await f.click('stu-attach')
  assert.equal(f.attached.at(-1)?.id, 'new-im')
})

test('slide navigation and safe text editing target the active slide of the current deck', async () => {
  const f = fixture([deck])
  await f.ui.open([deck])
  await f.click('stu-next')
  assert.ok(f.requests.some(r => r.action === 'preview' && r.id === 'ppt' && r.slide === 1))
  assert.equal(f.get('stu-pptx-text').value, '<b>строка</b>')
  f.get('stu-pptx-text').value = 'new text <script>'
  f.dem.studio = async req => {
    if (req.action === 'edit') { f.requests.push(structuredClone(req)); return { ...deck, id: 'new-deck', parentId: deck.id } }
    return f.baseCall(req)
  }
  await f.click('stu-pptx-replace')
  assert.deepEqual(f.requests.find(r => r.action === 'edit'), { action: 'edit', id: 'ppt', operations: [{ op: 'replace', slide: 1, index: 0, text: 'new text <script>' }] })
  await f.click('stu-pdf')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'new-deck', format: 'pdf' })
})

test('vision results can be added to the draft for review without sending chat', async () => {
  const f = fixture([image], [profile], { server: 'local', model: 'text' })
  await f.ui.open([image])
  await f.click('stu-tab-vision')
  f.get('stu-vision-prompt').value = 'Read it'
  f.dem.studio = async req => {
    if (req.action === 'vision') { f.requests.push(structuredClone(req)); return '<script> result' }
    return f.baseCall(req)
  }
  await f.click('stu-vision-run')
  assert.deepEqual(f.requests.find(r => r.action === 'vision'), { action: 'vision', id: 'im', profile: 'local', model: 'text', prompt: 'Read it' })
  await f.click('stu-send-analysis')
  assert.equal(f.get('prompt').value, 'draft\n\n<script> result')
  assert.equal(f.get('dem-studio-dialog').open, false)
})

test('cancelled generation restores actionable controls and preserves the current document', async () => {
  const f = fixture([image], [profile], { server: 'local', model: 'text' })
  await f.ui.open([image])
  await f.click('stu-tab-generate')
  f.get('stu-generate-model').value = 'custom-image-model'
  f.get('stu-generate-prompt').value = 'change color'
  const pending = Promise.withResolvers()
  f.dem.studio = async req => {
    if (req.action === 'generate') { f.requests.push(structuredClone(req)); return pending.promise }
    if (req.action === 'cancel') { pending.reject(Error('cancelled')); return f.baseCall(req) }
    return f.baseCall(req)
  }
  const running = f.click('stu-generate-run')
  await new Promise(setImmediate)
  assert.deepEqual(f.requests.at(-1), { action: 'generate', id: 'im', profile: 'local', model: 'custom-image-model', prompt: 'change color' })
  assert.equal(f.get('stu-close').disabled, true)
  await f.click('stu-cancel')
  await running
  assert.equal(f.get('stu-close').disabled, false)
  assert.equal(f.state.studio.generate.model, 'custom-image-model')
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
})

test('planning uses the selected main model and explicit local image ids', async () => {
  const f = fixture([image], [profile], { server: 'local', model: 'text' })
  await f.ui.open([image])
  await f.click('stu-new')
  await f.click('stu-tab-plan')
  f.get('stu-plan-prompt').value = 'Make slides'
  f.get('stu-plan-images').options.find(x => x.value === 'im').selected = true
  f.dem.studio = async req => {
    if (req.action === 'plan') { f.requests.push(structuredClone(req)); return deck }
    return f.baseCall(req)
  }
  await f.click('stu-plan-run')
  assert.deepEqual(f.requests.find(r => r.action === 'plan'), { action: 'plan', profile: 'local', model: 'text', prompt: 'Make slides', images: ['im'] })
})

test('schematic canvas text uses actual slide height for point sizes', async () => {
  const { ui } = fixture()
  const ctx = canvasContext(), drawn = []
  ctx.fillText = text => drawn.push({ text, font: ctx.font })
  ctx.drawImage = () => { throw Error('A remote image was loaded') }
  const canvas = { width: 960, height: 540, getContext: () => ctx }
  await ui.drawSlide(canvas, { width: 10, height: 7.5, slide: { elements: [
    { type: 'text', x: 0, y: 0, w: 1, h: 1, text: 'Hello', color: '222222', fontSize: 24, bold: true },
    { type: 'image', x: 0, y: 0, w: 1, h: 1, dataUrl: 'https://example.invalid/leak.png' },
  ] } })
  assert.equal(drawn[0]?.text, 'Hello')
  assert.match(drawn[0]?.font, /bold 24px/)
})

test('rapid slide navigation waits for the previous IPC preview before rendering the new page', async () => {
  const f = fixture([deck])
  const firstPreview = Promise.withResolvers(), previewStarted = Promise.withResolvers()
  let busy = false
  f.dem.studio = async req => {
    if (req.action !== 'preview') return f.baseCall(req)
    f.requests.push(structuredClone(req))
    if (busy) throw Error('Another studio operation is running')
    busy = true
    if (!req.slide) { previewStarted.resolve(); await firstPreview.promise }
    busy = false
    return { width: 10, height: 7.5, count: 2, slide: { title: '', texts: ['Page ' + (req.slide + 1)], elements: [] } }
  }
  const opening = f.ui.open([deck])
  await previewStarted.promise
  const moving = f.click('stu-next')
  await new Promise(setImmediate)
  assert.equal(f.requests.filter(r => r.action === 'preview').length, 1)
  firstPreview.resolve()
  await Promise.all([opening, moving])
  assert.equal(f.get('stu-pptx-text').value, 'Page 2')
})

test('forget removes only the chosen version and retains its accessible predecessor', async () => {
  const variant = { ...image, id: 'variant', parentId: image.id }
  const f = fixture([image, variant])
  await f.ui.open()
  assert.ok(f.get('stu-compare').options.some(o => o.value === 'im'))
  await f.click('stu-forget')
  assert.ok(f.requests.some(r => r.action === 'forget' && r.id === 'variant'))
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
})

test('a presentation can insert and replace images from the local studio', async () => {
  const f = fixture([image, deck])
  let edited = 0
  f.dem.studio = async req => {
    if (req.action === 'preview' && req.id !== image.id) return { width: 10, height: 7.5, count: 2,
      slide: { title: '', texts: [], elements: [{ type: 'image', imageIndex: 0, x: .1, y: .2, w: .5, h: .5 }] } }
    if (req.action === 'edit') {
      f.requests.push(structuredClone(req))
      return { ...deck, id: `edited-${++edited}`, parentId: req.id }
    }
    return f.baseCall(req)
  }
  await f.ui.open([deck])
  f.get('stu-pptx-img').value = image.id
  await f.click('stu-pptx-add-image')
  assert.deepEqual(f.requests.at(-1), { action: 'edit', id: 'ppt', operations: [{ op: 'image', slide: 0, image: 'im' }] })
  f.get('stu-pptx-img').value = image.id
  await f.click('stu-pptx-replace-image')
  assert.deepEqual(f.requests.at(-1), { action: 'edit', id: 'edited-1', operations: [{ op: 'replaceImage', slide: 0, index: 0, image: 'im' }] })
  await f.click('stu-slide-duplicate')
  assert.deepEqual(f.requests.at(-1), { action: 'edit', id: 'edited-2', operations: [{ op: 'duplicate', slide: 0 }] })
})

test('dropped media is imported after an in-flight preview and opens in the studio', async () => {
  const f = fixture([deck])
  const started = Promise.withResolvers(), preview = Promise.withResolvers()
  let busy = false
  f.dem.studio = async req => {
    if (req.action === 'preview' && req.id === deck.id) {
      busy = true
      started.resolve()
      await preview.promise
      busy = false
    }
    if (req.action === 'import') {
      assert.equal(busy, false)
      f.requests.push(structuredClone(req))
      return [image]
    }
    return f.baseCall(req)
  }
  const opening = f.ui.open([deck])
  await started.promise
  const importing = f.ui.importFiles([{ name: 'dropped.png', data: new Uint8Array([0]) }])
  await new Promise(setImmediate)
  assert.ok(!f.requests.some(r => r.action === 'import'))
  preview.resolve()
  await Promise.all([opening, importing])
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
})

test('a removed document is not recreated by opening its stale attachment in chat history', async () => {
  const f = fixture([image])
  await f.ui.open([image])
  await f.click('stu-forget')
  await f.click('stu-close')
  f.dem.studio = async req => {
    if (req.action === 'list') { f.requests.push(structuredClone(req)); return [] }
    return f.baseCall(req)
  }
  const previous = f.requests.length
  await f.ui.open([image])
  assert.ok(!f.requests.slice(previous).some(r => r.action === 'preview' && r.id === image.id))
  assert.match(f.get('stu-status').textContent, /недоступен|удалён/)
})

test('closing while a preview is pending cancels it and lets the next opening render again', async () => {
  const f = fixture([image])
  const started = Promise.withResolvers(), preview = Promise.withResolvers()
  let first = true
  f.dem.studio = async req => {
    if (req.action === 'preview' && first) {
      first = false
      started.resolve()
      return preview.promise
    }
    if (req.action === 'cancel') preview.reject(Error('cancelled preview'))
    return f.baseCall(req)
  }
  const opening = f.ui.open([image])
  await started.promise
  await f.click('stu-close')
  await opening
  assert.ok(f.requests.some(r => r.action === 'cancel'))
  await f.ui.open([image])
  assert.equal(f.get('dem-studio-dialog').open, true)
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
})

test('settings explicitly save the displayed default profile and model', async () => {
  const f = fixture([], [profile], { server: 'local', model: 'text' })
  await f.ui.open()
  await f.click('stu-settings')
  await f.click('stu-vision-save-settings')
  assert.deepEqual(f.writes.at(-1).studio.vision, { profile: 'local', model: 'text' })
})

test('AI slide creation requests generated illustrations only when explicitly selected', async () => {
  const generate = { profile: 'local', model: 'image-model' }
  const f = fixture([], [profile], { server: 'local', model: 'text', studio: { generate } })
  await f.ui.open()
  await f.click('stu-tab-plan')
  f.get('stu-plan-prompt').value = 'Slides about a harbor'
  f.get('stu-plan-illustrate').checked = true
  f.dem.studio = async req => {
    if (req.action === 'plan') { f.requests.push(structuredClone(req)); return deck }
    return f.baseCall(req)
  }
  await f.click('stu-plan-run')
  assert.deepEqual(f.requests.find(r => r.action === 'plan'), { action: 'plan', profile: 'local', model: 'text', prompt: 'Slides about a harbor', generate, illustrate: true })
})

test('reopening a newest-first library selects the latest version and preserves version labels', async () => {
  const f = fixture([{ ...image, id: 'new', parentId: 'im', created: 200 }, { ...image, created: 100 }])
  await f.ui.open()
  assert.equal(f.requests.at(-1).id, 'new')
  await f.click('stu-version-im')
  await f.click('stu-doc-im')
  assert.equal(f.requests.at(-1).id, 'new')
  assert.match(f.get('stu-version-new').textContent, /Версия 2/)
})

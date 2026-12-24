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
      this.style = {}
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
    get options() { return this.children.flatMap(x => x.tagName === 'optgroup' ? x.children : x) }
    descendants(tag) {
      return this.children.flatMap(child => [...(child.tagName === tag ? [child] : []), ...child.descendants(tag)])
    }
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
  return { window, ui, get, dem, baseCall, requests, attached, writes, state, nodes,
    click: async id => { const el = get(id); assert.equal(el.disabled, false); return await el.onclick() } }
}
const image = { id: 'im', name: '<img>.png', kind: 'image', mime: 'image/png', size: 20, width: 100, height: 80 }
const deck = { id: 'ppt', name: 'Проект.pptx', kind: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: 30, width: 10, height: 7.5, count: 2 }
const profile = { id: 'local', name: 'Local', type: 'openai', models: ['text'], model: 'text' }

function canvasContext() {
  return { fillRect() {}, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {},
    measureText(text) { return { width: text.length * 5 } }, fillText() {} }
}

function stubResponses(f, replies) {
  f.dem.studio = async req => {
    if (!Object.hasOwn(replies, req.action)) return f.baseCall(req)
    f.requests.push(structuredClone(req))
    const reply = replies[req.action]
    return typeof reply === 'function' ? reply(req) : reply
  }
}
async function compose(f, prompt) {
  f.get('stu-compose-prompt').value = prompt
  return f.click('stu-compose-send')
}

test('welcome shortcuts open the requested tab immediately and retain a pending illustration search', async () => {
  const f = fixture([deck, image])
  await openRefresh(f)
  await f.click('stu-close')
  const listing = Promise.withResolvers()
  stubResponses(f, { list: () => listing.promise, compose: { text:'Готово' } })
  const opening = f.ui.open([], { mode:'image' })
  assert.equal(f.get('stu-tab-image').attributes['aria-selected'], 'true')
  assert.equal(f.get('stu-choice-board').hidden, true)
  listing.resolve([deck, image])
  await opening
  await compose(f, 'Создай рисунок')
  assert.equal(f.requests.at(-1).mode, 'image')
  assert.equal(f.requests.at(-1).id, undefined)
  await f.click('stu-close')
  await f.ui.open([], { mode:'deck' })
  assert.equal(f.get('stu-tab-deck').attributes['aria-selected'], 'true')
  assert.equal(f.get('stu-choice-board').hidden, false)
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'], 'true')
  assert.equal(f.requests.filter(r => r.action === 'search').length, 1)
})

test('ordinary opening keeps the library but starts both tabs without a document or old context', async () => {
  const f = fixture([deck, image])
  await f.ui.open()
  assert.ok(!f.nodes.has('stu-new'))
  assert.ok(!f.requests.some(r => r.action === 'preview'))
  await f.click('stu-doc-ppt')
  f.get('stu-media-0').checked = true
  f.get('stu-media-0').onchange()
  stubResponses(f, { compose: { text: 'Уточните старую правку' } })
  await compose(f, 'Старая правка')
  await f.click('stu-tab-image')
  await f.click('stu-doc-im')
  await compose(f, 'Старая картинка')
  await f.click('stu-close')
  await f.ui.open()
  await compose(f, 'Новая картинка')
  assert.deepEqual(f.requests.at(-1), { action: 'compose', mode: 'image', profile: 'alice-free', model: 'alice-free', prompt: 'Новая картинка' })
  await f.click('stu-tab-deck')
  assert.equal(f.get('stu-compose-prompt').value, '')
  await compose(f, 'Новая презентация')
  assert.deepEqual(f.requests.at(-1), { action: 'compose', mode: 'deck', profile: 'alice-free', model: 'alice-free', prompt: 'Новая презентация' })
  assert.ok(f.nodes.has('stu-doc-ppt'))
})

test('a fresh session clears the previous file and status before the library returns, even if it fails', async () => {
  const f = fixture([deck])
  await f.ui.open([deck])
  await f.click('stu-save')
  assert.match(f.get('stu-status').textContent, /сохранён/)
  await f.click('stu-close')
  const listing = Promise.withResolvers()
  stubResponses(f, { list: () => listing.promise, compose: { text:'Новый документ' } })
  const opening = f.ui.open()
  const status = f.get('stu-status').textContent
  listing.reject(Error('Библиотека недоступна'))
  await opening
  assert.equal(status, '')
  assert.match(f.get('stu-status').textContent, /Библиотека недоступна/)
  await compose(f, 'Без файла')
  assert.equal(f.requests.at(-1).id, undefined)
})

test('ordinary reopening preserves an unfinished search and its document across tabs', async () => {
  const f = fixture([deck, image])
  await f.ui.open([deck, image])
  stubResponses(f, { compose: { text: 'Поискать?', offer: { token: 'keep', queries: ['Сатурн'] } } })
  await compose(f, 'Добавь фото')
  await f.click('stu-tab-image')
  await f.click('stu-close')
  await f.ui.open()
  await f.click('stu-tab-deck')
  assert.match(f.get('stu-search-target').textContent, /Проект\.pptx/)
  assert.equal(f.get('stu-search-confirm').disabled, false)
  await f.click('stu-search-decline')
  await compose(f, 'Продолжим')
  assert.equal(f.requests.at(-1).id, deck.id)
  assert.deepEqual(f.requests.at(-1).images, ['im'])
})

test('deleting the only version starts empty instead of opening an unrelated document', async () => {
  const f = fixture([deck, { ...deck, id: 'other' }, image])
  await f.ui.open([deck, image])
  stubResponses(f, { compose: { text: 'Уточните' } })
  await compose(f, 'Старая правка')
  await f.click('stu-forget')
  await compose(f, 'Новый проект')
  assert.deepEqual(f.requests.at(-1), { action: 'compose', mode: 'deck', profile: 'alice-free', model: 'alice-free', prompt: 'Новый проект' })
})

test('two AI tabs create new media with Alice AI by default without any connections', async () => {
  const f = fixture()
  await f.ui.open()
  const tabs = f.get('stu-tabs').descendants('button')
  assert.deepEqual(tabs.map(tab => tab.textContent), ['Презентации', 'Изображения'])
  assert.equal(f.get('stu-compose-model').options[0].textContent, 'Алиса AI')
  assert.ok(!f.nodes.has('stu-settings'))
  stubResponses(f, { compose: req => req.mode === 'image' ? { text: 'Изображение готово', item: image } :
    { text: 'Презентация готова', item: deck } })
  await compose(f, 'Слайды о Сатурне')
  await f.click('stu-tab-image')
  assert.equal(f.get('stu-compose-model').value, 'alice-free')
  await compose(f, 'Картинка Сатурна')
  assert.deepEqual(f.requests.filter(req => req.action === 'compose'), [
    { action: 'compose', mode: 'deck', profile: 'alice-free', model: 'alice-free', prompt: 'Слайды о Сатурне' },
    { action: 'compose', mode: 'image', profile: 'alice-free', model: 'alice-free', prompt: 'Картинка Сатурна' },
  ])
  assert.match(f.get('stu-conversation').textContent, /Изображение готово/)
  await f.click('stu-tab-deck')
  assert.match(f.get('stu-conversation').textContent, /Презентация готова/)
  assert.equal(f.requests.at(-1).id, deck.id)
})

test('models are constrained to the connected profile catalog and deck requests use explicit local images', async () => {
  const f = fixture([image, deck], [
    { ...profile, models: ['text', 'extra'], model: 'current' },
    { ...profile, id: 'off', signedOut: true }, { ...profile, id: 'disabled', planDisabled: true },
  ], { server: 'local', model: 'main', studio: { generate: { profile: 'local', model: 'prior' } } })
  await f.ui.open([deck])
  await f.click('stu-next')
  assert.ok(f.requests.some(r => r.action === 'preview' && r.id === 'ppt' && r.slide === 1))
  assert.deepEqual(f.get('stu-compose-model').options.map(o => o.value), [
    'alice-free', '["local","text"]', '["local","extra"]', '["local","current"]',
  ])
  f.get('stu-compose-model').value = '["local","extra"]'
  f.get('stu-media-0').checked = true
  f.get('stu-media-0').onchange()
  stubResponses(f, { compose: { text: 'Готово', item: { ...deck, id: 'version' } } })
  await compose(f, 'Замени фон второго слайда')
  assert.deepEqual(f.requests.find(r => r.action === 'compose'), {
    action: 'compose', mode: 'deck', id: 'ppt', profile: 'local', model: 'extra',
    prompt: 'Замени фон второго слайда', images: ['im'],
  })
  assert.ok(f.get('stu-compare').options.some(o => o.value === 'ppt'))
  await f.click('stu-pdf')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'version', format: 'pdf' })
  assert.deepEqual(f.writes, [])
})

test('the dialog carries a clarifying reply and can send AI text to the main chat draft', async () => {
  const f = fixture([image])
  await f.ui.open([image])
  let step = 0
  stubResponses(f, { compose: () => ({ text: ++step === 1 ? 'Что распознать?' : '<script> result' }) })
  await compose(f, 'Распознай')
  assert.match(f.get('stu-conversation').textContent, /Что распознать/)
  await compose(f, 'Надпись')
  const [first, second] = f.requests.filter(r => r.action === 'compose')
  assert.deepEqual(first, { action: 'compose', mode: 'image', id: 'im',
    profile: 'alice-free', model: 'alice-free', prompt: 'Распознай' })
  assert.match(second.prompt, /Распознай[\s\S]*Что распознать\?[\s\S]*Надпись/)
  await f.click('stu-send-analysis')
  assert.equal(f.get('prompt').value, 'draft\n\n<script> result')
  assert.equal(f.get('dem-studio-dialog').open, false)
})

test('attaching an image clears document context before the next deck request', async () => {
  const f = fixture([image, deck])
  await f.ui.open([deck])
  stubResponses(f, { compose: { text: 'Какой цвет нужен?' } })
  await compose(f, 'Правка слайда до прикрепления')
  f.get('stu-media-0').checked = true
  f.get('stu-media-0').onchange()
  await compose(f, 'Нужен синий фон')
  assert.deepEqual(f.requests.at(-1), { action: 'compose', mode: 'deck', id: 'ppt',
    profile: 'alice-free', model: 'alice-free', prompt: 'Нужен синий фон', images: ['im'] })
})

test('search requires an explicit confirmation, exposes choices, and inserts the chosen ids', async () => {
  const f = fixture([deck])
  await f.ui.open([deck])
  const offer = { token: 'search-token', queries: ['Сатурн', 'Кольца Сатурна'] }
  const asset = (id, preview = 'data:image/png;base64,AAAA') => ({
    id, title: '<title>', preview, source: 'https://example.invalid/saturn.jpg', credit: 'NASA',
  })
  stubResponses(f, {
    compose: { text: 'Подобрать иллюстрации?', offer },
    search: { text: 'Выберите изображения', choices: { token: 'choice-token', groups: [
      { page: 0, pageCount: 1, label: 'Слайд 1 · Сатурн', query: offer.queries[0], options: [asset('a'), asset('b', 'https://example.invalid/photo.jpg'), asset('x')] },
      { page: 0, pageCount: 1, label: 'Слайд 2 · Кольца', query: offer.queries[1], options: [asset('c'), asset('d'), asset('e')] },
    ] } },
    apply: { text: 'Готово', item: { ...deck, id: 'illustrated' } },
  })
  await compose(f, 'Вставь фотографии')
  assert.equal(f.get('stu-search-query-0').value, 'Сатурн')
  assert.equal(f.get('stu-search-query-1').value, 'Кольца Сатурна')
  f.get('stu-search-query-0').value = 'https://example.invalid'
  await f.click('stu-search-confirm')
  assert.match(f.get('stu-search-validation').textContent, /буквы/)
  f.get('stu-search-query-0').value = 'Сатурн - снимок'
  f.get('stu-search-query-0').oninput()
  assert.ok(!f.requests.some(r => r.action === 'search'))
  await f.click('stu-search-confirm')
  assert.deepEqual(f.requests.at(-1), { action: 'search', token: 'search-token', queries: ['Сатурн - снимок', 'Кольца Сатурна'] })
  assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'], 'false')
  assert.equal(f.get('stu-search-apply').disabled, true)
  assert.equal(f.get('stu-search-selection').textContent, 'Выбрано 0 из 2')
  assert.equal(f.get('stu-choice-board').hidden, false)
  assert.equal(f.get('stu-choice-board').descendants('button').filter(b=>/^stu-choice-\d+-\d+$/.test(b.id)).length, 6)
  assert.equal(f.get('stu-workspace').attributes['data-choosing'], 'true')
  assert.match(f.get('stu-search-hint').textContent, /по одному/)
  assert.match(f.get('stu-search-group-0').textContent, /Слайд 1 · Сатурн/)
  assert.equal(f.get('stu-search-options-0').children.filter(b => b.attributes['aria-pressed'] !== undefined).length, 3)
  assert.equal(f.get('stu-search-options-0').children.filter(b => b.attributes['aria-haspopup'] === 'dialog').length, 3)
  assert.match(f.get('stu-choice-0-0').textContent, /1 ·/)
  assert.match(f.get('stu-choice-0-2').textContent, /3 ·/)
  await f.get('stu-search-apply').onclick()
  assert.ok(!f.requests.some(r => r.action === 'apply'))
  assert.equal(f.get('stu-choice-0-1').descendants('img').length, 0)
  assert.match(f.get('stu-choice-0-0').textContent, /NASA.*example\.invalid/)
  const log = f.get('stu-conversation')
  await f.click('stu-choice-0-1')
  assert.equal(f.get('stu-conversation'), log)
  assert.equal(f.get('stu-search-selection').textContent, 'Выбрано 1 из 2')
  assert.equal(f.get('stu-search-apply').disabled, true)
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'], 'true')
  await f.click('stu-tab-image')
  assert.equal(f.get('stu-choice-board').hidden, true)
  assert.equal(f.get('stu-choice-board').descendants('button').length, 0)
  await f.click('stu-tab-deck')
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'], 'true')
  await f.click('stu-choice-0-2')
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'], 'false')
  await f.click('stu-choice-1-0')
  assert.equal(f.get('stu-search-selection').textContent, 'Выбрано 2 из 2')
  assert.equal(f.get('stu-search-apply').disabled, false)
  await f.click('stu-search-apply')
  assert.equal(f.get('stu-choice-board').hidden, true)
  assert.equal(f.get('stu-workspace').attributes['data-choosing'], 'false')
  assert.deepEqual(f.requests.find(r => r.action === 'apply'), { action: 'apply', token: 'choice-token', ids: ['x', 'c'] })
  await f.click('stu-attach')
  assert.equal(f.attached.at(-1)?.id, 'illustrated')
})

test('a chat-originated offer stays in the requested tab and a failed search can be retried or declined', async () => {
  const f = fixture([image])
  const offer = { token: 'one', queries: ['Сатурн'] }
  let search = 0
  stubResponses(f, {
    search: () => {
      if (!search++) throw Error('Поиск недоступен')
      return { text: 'Ничего не найдено', offer: { ...offer, token: 'again' } }
    },
    discard: { text: 'Поиск отменён' },
  })
  await f.ui.open([image], { mode: 'deck', prompt: 'Презентация с фото', response: { text: 'Поискать?', offer } })
  assert.equal(f.get('stu-tab-deck').attributes['aria-selected'], 'true')
  assert.equal(f.get('stu-media-0').checked, true)
  assert.match(f.get('stu-conversation').textContent, /Презентация с фото/)
  assert.ok(!f.requests.some(r => r.action === 'compose'))
  await f.click('stu-search-confirm')
  assert.match(f.get('stu-conversation').textContent, /Поиск недоступен/)
  f.get('stu-search-query-0').value = 'Saturn'
  f.get('stu-search-query-0').oninput()
  await f.click('stu-search-confirm')
  assert.deepEqual(f.requests.at(-1), { action: 'search', token: 'one', queries: ['Saturn'] })
  assert.match(f.get('stu-search-confirm').textContent, /Повторить поиск/)
  await f.click('stu-search-decline')
  assert.deepEqual(f.requests.at(-1), { action: 'discard', token: 'again' })
  assert.match(f.get('stu-conversation').textContent, /Поиск отменён/)
})

test('an expired offer unlocks the composer and restores the original request', async () => {
  const f = fixture()
  await f.ui.open()
  stubResponses(f, {
    compose: { text: 'Поискать?', offer: { token: 'old', queries: ['Сатурн'] } },
    search: () => { throw Error('Предложение устарело. Отправьте задание ещё раз.') },
  })
  await compose(f, 'Слайды о Сатурне')
  await f.click('stu-search-confirm')
  assert.match(f.get('stu-conversation').textContent, /Предложение устарело/)
  assert.equal(f.get('stu-compose-send').disabled, false)
  assert.equal(f.get('stu-compose-prompt').value, 'Слайды о Сатурне')
})

test('a pending proposal locks its document, versions, and illustrations across tabs and entry points', async () => {
  const second = { ...deck, id: 'alternate', name: 'Другой проект.pptx' }
  const version = { ...deck, id: 'version', parentId: deck.id }
  const f = fixture([deck, second, version, image])
  await f.ui.open([deck, image])
  stubResponses(f, { compose: { text: 'Поискать?', offer: { token: 'deck-token', queries: ['Сатурн'] } } })
  await compose(f, 'Вставь картинку в первый проект')
  assert.match(f.get('stu-search-target').textContent, /Проект\.pptx/)
  for (const id of ['stu-pick', 'stu-forget', 'stu-doc-alternate', 'stu-version-version'])
    assert.equal(f.get(id).disabled, true, id)
  await f.get('stu-doc-alternate').onclick()
  await f.ui.importFiles([{ name: 'dropped.pptx' }])
  assert.ok(!f.requests.some(r => r.action === 'import'))
  await f.ui.open([second])
  assert.match(f.get('stu-search-target').textContent, /Проект\.pptx/)
  assert.notEqual(f.requests.at(-1)?.id, second.id)
  await f.click('stu-tab-image')
  await f.ui.open([image])
  assert.equal(f.get('stu-forget').disabled, true)
  await f.get('stu-forget').onclick()
  assert.ok(!f.requests.some(r => r.action === 'forget'))
  await f.click('stu-tab-deck')
  assert.match(f.get('stu-search-target').textContent, /Проект\.pptx/)
  await f.ui.open([second], { mode: 'deck', prompt: 'Поиск для другого проекта', response: {
    text: 'Поискать другое?', offer: { token: 'next-token', queries: ['Юпитер'] },
  } })
  assert.match(f.get('stu-search-target').textContent, /Другой проект\.pptx/)
  await f.ui.open([image])
  assert.equal(f.get('stu-forget').disabled, false)
})

test('image search shows progress and the selected source appears under the result preview', async () => {
  const f = fixture()
  await f.ui.open()
  await f.click('stu-tab-image')
  const composing = Promise.withResolvers(), searching = Promise.withResolvers()
  const source = 'https://images.example.invalid/Вулкан'
  stubResponses(f, {
    compose: () => composing.promise,
    search: () => searching.promise,
    apply: { text: 'Готово\nФотограф · ' + source, item: image },
    preview: { dataUrl: 'data:image/png;base64,AAAA' },
  })
  const writing = compose(f, 'Нарисуй вулкан')
  assert.match(f.get('stu-progress').textContent, /Алиса AI/)
  composing.resolve({ text: 'Поискать?', offer: { token: 'search', queries: ['Вулкан'] } })
  await writing
  assert.match(f.get('stu-search-target').textContent, /Новое изображение/)
  assert.match(f.get('stu-search-confirm').textContent, /Яндекс Картинк/)
  const finding = f.click('stu-search-confirm')
  assert.equal(f.get('stu-progress').textContent, 'Ищу изображения…')
  searching.resolve({ text: 'Выберите изображение', choices: {
    token: 'apply', groups: [{ query: 'Вулкан', options: [
      { id: 'first', title: 'Первый', source: 'https://images.example.invalid/Первый' },
      { id: 'second', title: 'Вулкан', source, credit: 'Фотограф' },
    ] }],
  } })
  await finding
  assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'], 'true')
  assert.equal(f.get('stu-search-apply').disabled, false)
  const log = f.get('stu-conversation')
  await f.click('stu-choice-0-1')
  assert.equal(f.get('stu-conversation'), log)
  await f.click('stu-close')
  await f.ui.open()
  await f.click('stu-tab-deck')
  await f.click('stu-tab-image')
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'], 'true')
  await f.click('stu-search-apply')
  assert.equal(f.get('stu-progress').hidden, true)
  const [sources] = f.get('stu-conversation').descendants('details')
  assert.equal(sources.descendants('summary')[0].textContent, 'Источники изображений')
  assert.equal(sources.open, false)
  assert.ok(sources.descendants('li')[0].textContent.includes(source))
  assert.match(f.get('stu-preview-source').textContent, /Фотограф/)
  assert.ok(f.get('stu-preview-source').textContent.includes(source))
})

test('cancel restores the prompt and controls while preserving the original image', async () => {
  const f = fixture([image])
  await f.ui.open([image])
  const pending = Promise.withResolvers()
  stubResponses(f, {
    compose: () => pending.promise,
    cancel: () => pending.resolve({ text: 'Slow result', item: { ...image, id: 'late' } }),
  })
  const running = compose(f, 'change color')
  await new Promise(setImmediate)
  assert.deepEqual(f.requests.at(-1), {
    action: 'compose', mode: 'image', id: 'im', profile: 'alice-free', model: 'alice-free', prompt: 'change color',
  })
  assert.equal(f.get('stu-close').disabled, true)
  await f.click('stu-cancel')
  await running
  assert.equal(f.get('stu-close').disabled, false)
  assert.equal(f.get('stu-compose-prompt').value, 'change color')
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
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
  assert.equal(f.get('stu-count').textContent, 'Слайд 2 из 2')
  assert.equal(f.requests.at(-1).slide, 1)
})

test('forget removes only the chosen version and retains its accessible predecessor', async () => {
  const variant = { ...image, id: 'variant', parentId: image.id }
  const f = fixture([image, variant])
  await f.ui.open([variant])
  assert.ok(f.get('stu-compare').options.some(o => o.value === 'im'))
  await f.click('stu-forget')
  assert.ok(f.requests.some(r => r.action === 'forget' && r.id === 'variant'))
  await f.click('stu-save')
  assert.deepEqual(f.requests.at(-1), { action: 'save', id: 'im' })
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

test('a newest-first library opens its latest version only on explicit selection', async () => {
  const f = fixture([{ ...image, id: 'new', parentId: 'im', created: 200 }, { ...image, created: 100 }])
  await f.ui.open()
  assert.ok(!f.requests.some(r => r.action === 'preview'))
  await f.click('stu-tab-image')
  await f.click('stu-doc-im')
  assert.equal(f.requests.at(-1).id, 'new')
  await f.click('stu-version-im')
  await f.click('stu-doc-im')
  assert.equal(f.requests.at(-1).id, 'new')
  assert.match(f.get('stu-version-new').textContent, /Версия 2/)
})

test('illustrated slide previews and PDF shrink long headings instead of losing the last word', async () => {
  const { ui } = fixture()
  const ctx = canvasContext(), drawn = []
  ctx.measureText = text => ({ width:parseFloat(ctx.font.replace('bold ', '')) * text.length * 0.58 })
  ctx.fillText = text => drawn.push(text)
  const canvas = { width:960, height:540, getContext:()=>ctx }
  await ui.drawSlide(canvas, { width:13.33, height:7.5, slide:{elements:[
    { type:'text', x:0.04, y:0.25, w:0.27, h:0.083, text:'Извержения Этны', fontSize:32, bold:true },
  ]}})
  assert.equal(drawn.join(' '),'Извержения Этны')
})


test('deck search compares images while the request is pending', async () => {
  const f = fixture([deck])
  await f.ui.open([deck])
  const searching = Promise.withResolvers()
  stubResponses(f, {
    compose: { text: 'Поискать?', offer: { token: 'search', queries: ['Сатурн'] } },
    search: () => searching.promise,
  })
  await compose(f, 'Добавь иллюстрации')
  const finding = f.click('stu-search-confirm')
  assert.equal(f.get('stu-progress').textContent, 'Ищу и сравниваю изображения…')
  searching.resolve({ text: 'Недостаточно изображений', offer: { token: 'retry', queries: ['Сатурн'] } })
  await finding
  assert.match(f.get('stu-search-confirm').textContent, /Повторить поиск/)
})


async function openRefresh(f, more) {
  const group = prefix => ({ page:0,pageCount:1,label:'Слайд ' + prefix, query:prefix,
    options:[1,2,3].map(i=>({id:prefix+i,title:prefix+i,preview:'data:image/png;base64,AAAA'})) })
  await f.ui.open()
  stubResponses(f, {
    compose:{ text:'Найти?',offer:{token:'initial',queries:['A','B']} },
    search:{ text:'Выберите',choices:{token:'first',groups:[group('A'),group('B')]} },
    more:more || {text:'Готово',replacement:{index:1,token:'second',group:{...group('C'),page:1,pageCount:2,label:'Слайд B',query:'B'}}},
    apply:{ text:'Готово',item:deck },
  })
  await compose(f,'Два слайда')
  await f.click('stu-search-confirm')
  await f.click('stu-choice-0-1')
  await f.click('stu-choice-1-2')
}

test('more requests only one row, preserves other choices and disables insertion until the new pick',async()=>{
  const f=fixture()
  await openRefresh(f)
  assert.equal(f.get('stu-search-more-1').textContent,'Ещё 3 варианта')
  assert.match(f.get('stu-search-more-1').attributes['aria-label'],/Слайд B/)
  const kept=f.get('stu-choice-0-1')
  f.get('stu-choice-board').scrollTop=123
  await f.click('stu-search-more-1')
  assert.deepEqual(f.requests.at(-1),{action:'more',index:1,token:'first'})
  assert.equal(f.get('stu-choice-0-1'),kept)
  assert.equal(f.get('stu-choice-board').scrollTop,123)
  assert.equal(kept.attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-search-selection').textContent,'Выбрано 1 из 2')
  assert.equal(f.get('stu-search-apply').disabled,true)
  for(const i of [0,1,2]) {
    const tile=f.get('stu-choice-1-'+i)
    assert.equal(tile.attributes['aria-pressed'],'false')
    assert.match(tile.textContent,/C[123]/)
  }
  await f.click('stu-close')
  await f.ui.open()
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'],'true')
  assert.match(f.get('stu-choice-1-0').textContent,/C1/)
  await f.click('stu-choice-1-0')
  await f.click('stu-search-apply')
  assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'second',ids:['A2','C1']})
})

test('failed or incomplete refresh leaves original options, selections and apply token intact', async()=>{
  for (const more of [()=>{throw Error('Не удалось найти три новых изображения')},
    {replacement:{index:0,token:'wrong',group:{options:[]}}}]) {
    const f=fixture()
    await openRefresh(f,more)
    await f.click('stu-search-more-1')
    assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
    assert.equal(f.get('stu-search-selection').textContent,'Выбрано 2 из 2')
    assert.ok(f.get('stu-status').textContent)
    await f.click('stu-search-apply')
    assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'first',ids:['A2','B3']})
  }
})

test('a late stop cannot discard a completed refresh token and invalidate selections on the other slides', async()=>{
  const ready=Promise.withResolvers(), replacement=Promise.withResolvers()
  const f=fixture()
  await openRefresh(f,()=>{ready.resolve(); return replacement.promise})
  const refresh=f.click('stu-search-more-1')
  await ready.promise
  await f.click('stu-cancel')
  replacement.resolve({text:'Готово',replacement:{index:1,token:'committed',group:{
    page:1,pageCount:2,query:'B',label:'Слайд B',options:['X','Y','Z'].map(id=>({id,title:id})),
  }}})
  await refresh
  assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-search-apply').disabled,true)
  await f.click('stu-choice-1-2')
  await f.click('stu-search-apply')
  assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'committed',ids:['A2','Z']})
})


test('row history restores picks in both directions, keeps other rows and survives tabs before apply', async()=>{
  const f=fixture()
  await openRefresh(f)
  assert.equal(f.get('stu-search-nav-1').hidden,true)
  await f.click('stu-search-more-1')
  assert.equal(f.get('stu-search-page-1').textContent,'2 из 2')
  assert.equal(f.get('stu-search-nav-0').hidden,true)
  assert.equal(f.get('stu-search-nav-1').hidden,false)
  assert.equal(f.get('stu-search-next-1').disabled,true)
  await f.click('stu-choice-1-0')
  const kept=f.get('stu-choice-0-1')
  f.get('stu-choice-board').scrollTop=77
  const base=f.dem.studio
  let n=0
  f.dem.studio=async req=>{
    if(req.action!=='choicePage') return base(req)
    f.requests.push(structuredClone(req))
    const prefix=req.page===0?'B':'C'
    return {text:'Готово',replacement:{index:1,token:'page'+(++n),group:{
      query:'B',label:'Слайд B',page:req.page,pageCount:2,
      options:[1,2,3].map(i=>({id:prefix+i,title:prefix+i})),
    }}}
  }
  await f.click('stu-search-prev-1')
  assert.deepEqual(f.requests.at(-1),{action:'choicePage',token:'second',index:1,page:0})
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-search-prev-1').disabled,true)
  assert.equal(f.get('stu-search-page-1').textContent,'1 из 2')
  assert.equal(f.get('stu-choice-0-1'),kept)
  assert.equal(f.get('stu-choice-board').scrollTop,77)
  await f.click('stu-choice-1-1')
  await f.click('stu-search-next-1')
  assert.equal(f.get('stu-choice-1-0').attributes['aria-pressed'],'true')
  await f.click('stu-tab-image')
  await f.click('stu-tab-deck')
  await f.click('stu-search-prev-1')
  assert.equal(f.get('stu-choice-1-1').attributes['aria-pressed'],'true')
  await f.click('stu-search-apply')
  assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'page3',ids:['A2','B2']})
})

test('history failure preserves displayed page, selection and token',async()=>{
  const f=fixture()
  await openRefresh(f)
  await f.click('stu-search-more-1')
  await f.click('stu-choice-1-1')
  const base=f.dem.studio
  f.dem.studio=async req=>{
    if(req.action==='choicePage') throw Error('Ошибка перехода')
    return base(req)
  }
  await f.click('stu-search-prev-1')
  assert.equal(f.get('stu-search-page-1').textContent,'2 из 2')
  assert.equal(f.get('stu-choice-1-1').attributes['aria-pressed'],'true')
  await f.click('stu-search-apply')
  assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'second',ids:['A2','C2']})
})

test('more from an older page appends a blank page and retains the old choice',async()=>{
  const f=fixture()
  await openRefresh(f)
  await f.click('stu-search-more-1')
  const base=f.dem.studio
  f.dem.studio=async req=>{
    if(!['choicePage','more'].includes(req.action)) return base(req)
    f.requests.push(structuredClone(req))
    const page=req.action==='more'?2:0
    return {replacement:{index:1,token:'t'+f.requests.length,group:{query:'B',page,
      pageCount:req.action==='more'?3:(req.token==='second'?2:3),
      options:[1,2,3].map(i=>({id:(page?'D':'B')+i,title:'Image'})),
    }}}
  }
  await f.click('stu-search-prev-1')
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  await f.click('stu-search-more-1')
  assert.equal(f.get('stu-search-page-1').textContent,'3 из 3')
  assert.equal(f.get('stu-search-apply').disabled,true)
  for(const i of [0,1,2]) assert.equal(f.get('stu-choice-1-'+i).attributes['aria-pressed'],'false')
})

test('malformed navigation metadata preserves the current row and token',async()=>{
  for(const page of [-1,2,0.5]) {
    const f=fixture()
    await openRefresh(f)
    await f.click('stu-search-more-1')
    await f.click('stu-choice-1-1')
    const base=f.dem.studio
    f.dem.studio=async req=>req.action==='choicePage'?{replacement:{index:1,token:'bad',group:{
      query:'B',page,pageCount:2,options:['X','Y','Z'].map(id=>({id})),
    }}}:base(req)
    await f.click('stu-search-prev-1')
    assert.equal(f.get('stu-search-page-1').textContent,'2 из 2')
    assert.equal(f.get('stu-choice-1-1').attributes['aria-pressed'],'true')
    await f.click('stu-search-apply')
    assert.equal(f.requests.find(r=>r.action==='apply').token,'second')
  }
})

test('history returns to an unmarked set without borrowing the selection from another page',async()=>{
  const f=fixture()
  await f.ui.open()
  const batch=page=>({query:'B',page,pageCount:2,
    options:[1,2,3].map(i=>({id:'B'+page+i,title:'Image'}))})
  stubResponses(f,{
    compose:{text:'Найти?',offer:{token:'initial',queries:['B']}},
    search:{text:'Выберите',choices:{token:'first',groups:[{...batch(0),pageCount:1}]}},
    more:{replacement:{index:0,token:'second',group:batch(1)}},
    choicePage:args=>({replacement:{index:0,token:'set'+args.page,group:batch(args.page)}}),
  })
  await compose(f,'Один слайд')
  await f.click('stu-search-confirm')
  await f.click('stu-search-more-0')
  await f.click('stu-choice-0-0')
  await f.click('stu-close')
  await f.ui.open()
  await f.click('stu-search-prev-0')
  assert.equal(f.get('stu-search-selection').textContent,'Выбрано 0 из 1')
  assert.equal(f.get('stu-search-apply').disabled,true)
  await f.click('stu-search-next-0')
  assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-search-apply').disabled,false)
})

test('refining one slide appends a set, updates its phrase and preserves choices through history',async()=>{
  const f=fixture()
  await openRefresh(f)
  const kept=f.get('stu-choice-0-1')
  const batch=(query,page)=>({query,label:'Слайд B',page,pageCount:2,
    options:[1,2,3].map(i=>({id:(page?'C':'B')+i,title:'Image'}))})
  stubResponses(f,{
    more:req=>({replacement:{index:1,token:'refined',group:batch(req.query,1)}}),
    choicePage:req=>({replacement:{index:1,token:'history'+req.page,group:batch(req.page?'Новое море':'B',req.page)}}),
    apply:{text:'Готово',item:deck},
  })
  await f.click('stu-search-refine-1')
  const field=f.get('stu-search-phrase-1')
  assert.equal(field.value,'B')
  assert.equal(f.get('stu-search-more-1').disabled,true)
  assert.equal(f.get('stu-search-more-0').disabled,false)
  assert.equal(field.focused,true)
  assert.match(f.get('stu-search-refinement-1').textContent,/Яндекс Картинки/)
  field.value='  Новое   море  '
  await field.events.keydown({key:'Enter',preventDefault(){}})
  assert.deepEqual(f.requests.at(-1),{action:'more',token:'first',index:1,query:'Новое море'})
  assert.equal(f.get('stu-search-query-label-1').textContent,'Новое море')
  assert.equal(f.get('stu-search-refinement-1').hidden,true)
  assert.equal(f.get('stu-search-more-1').disabled,false)
  assert.equal(f.get('stu-choice-0-1'),kept)
  assert.equal(kept.attributes['aria-pressed'],'true')
  await f.click('stu-choice-1-0')
  await f.click('stu-search-prev-1')
  assert.equal(f.get('stu-search-query-label-1').textContent,'B')
  await f.click('stu-search-refine-1')
  assert.equal(field.value,'B')
  await f.click('stu-search-cancel-1')
  assert.equal(f.requests.filter(r=>r.action==='more').length,1)
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  await f.click('stu-search-next-1')
  assert.equal(f.get('stu-choice-1-0').attributes['aria-pressed'],'true')
})

test('refinement validates locally, cancels and retains draft and selection on failure',async()=>{
  const f=fixture()
  await openRefresh(f,()=>{throw Error('Поиск недоступен')})
  await f.click('stu-search-refine-1')
  const field=f.get('stu-search-phrase-1')
  for(const query of ['', '!!!', 'x'.repeat(101)]) {
    field.value=query
    await f.click('stu-search-submit-1')
    assert.equal(field.attributes['aria-invalid'],'true')
    assert.equal(f.requests.filter(r=>r.action==='more').length,0)
  }
  field.value='Море'
  await f.click('stu-search-submit-1')
  assert.equal(f.get('stu-search-refinement-1').hidden,false)
  assert.match(f.get('stu-search-error-1').textContent,/Поиск недоступен/)
  assert.equal(field.value,'Море')
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  await field.events.keydown({key:'Escape',preventDefault(){}})
  assert.equal(f.get('stu-search-refinement-1').hidden,true)
  await f.click('stu-search-refine-1')
  assert.equal(field.value,'B')
})

test('standalone image sets share the spacious board, refine and restore incomplete initial sets across tabs', async()=>{
  for(const size of [1,2,3]) {
    const f=fixture()
    await f.ui.open([], {mode:'image'})
    const batch=(page,query)=>({page,pageCount:page?2:1,query,
      options:Array.from({length:page?3:size},(_,i)=>({id:`${page}-${i}`,title:'Фото',preview:'data:image/png;base64,AB'+page+i}))})
    stubResponses(f,{
      compose:{offer:{token:'offer',queries:['Море']}},
      search:{choices:{token:'initial',groups:[batch(0,'Море')]}},
      more:req=>({replacement:{index:0,token:'new',group:batch(1,req.query)}}),
      choicePage:req=>({replacement:{index:0,token:'page'+req.page,group:{...batch(req.page,req.page?'Зимнее море':'Море'),pageCount:2}}}),
      apply:{item:image},
    })
    await compose(f,'Фото моря')
    await f.click('stu-search-confirm')
    assert.equal(f.get('stu-choice-board').hidden,false)
    assert.equal(f.get('stu-choice-board').descendants('button').includes(f.get('stu-choice-0-0')),true)
    assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'true')
    assert.equal(f.get('stu-selected-photo').src,'data:image/png;base64,AB00')
    await f.click('stu-search-refine-0')
    assert.doesNotMatch(f.get('stu-search-phrase-0').attributes['aria-label'],/слайд/i)
    assert.doesNotMatch(f.get('stu-search-hint').textContent,/слева|слайд/i)
    f.get('stu-search-phrase-0').value='Зимнее море'
    await f.click('stu-search-submit-0')
    assert.deepEqual(f.requests.at(-1),{action:'more',index:0,token:'initial',query:'Зимнее море'})
    assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'true')
    assert.equal(f.get('stu-search-apply').disabled,false)
    assert.equal(f.get('stu-search-selection').textContent,'Выбран вариант 1 из 3')
    await f.click('stu-choice-0-2')
    assert.equal(f.get('stu-search-selection').textContent,'Выбран вариант 3 из 3')
    assert.equal(f.get('stu-selected-photo').src,'data:image/png;base64,AB12')
    await f.click('stu-tab-deck')
    await f.click('stu-tab-image')
    await f.click('stu-search-prev-0')
    assert.deepEqual(f.requests.at(-1),{action:'choicePage',index:0,token:'new',page:0})
    assert.equal(f.get('stu-search-query-label-0').textContent,'Море')
    assert.equal(f.get('stu-search-options-0').children.length,size)
    assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'true')
    assert.equal(f.get('stu-selected-photo').src,'data:image/png;base64,AB00')
    await f.click('stu-search-next-0')
    assert.equal(f.get('stu-selected-photo').src,'data:image/png;base64,AB12')
    assert.equal(f.get('stu-choice-0-2').attributes['aria-pressed'],'true')
    assert.equal(f.get('stu-search-query-label-0').textContent,'Зимнее море')
    await f.click('stu-search-apply')
    assert.deepEqual(f.requests.find(r=>r.action==='apply'),{action:'apply',token:'page1',ids:['1-2']})
    assert.equal(f.requests.filter(r=>r.action==='search').length,1)
  }
})

test('standalone more uses the current phrase and rejects incomplete new sets without losing the choice', async()=>{
  const f=fixture()
  await f.ui.open([], {mode:'image'})
  const first={query:'Лес',options:[{id:'old',title:'Лес',preview:'https://example.invalid/blocked.jpg'}]}
  stubResponses(f,{
    compose:{choices:{token:'initial',groups:[first]}},
    more:{replacement:{index:0,token:'bad',group:{query:'Лес',page:1,pageCount:2,options:[{id:'bad'}]}}},
  })
  await compose(f,'Лес')
  assert.equal(f.get('stu-selected-photo').hidden,true)
  assert.ok(!f.get('stu-selected-photo').src)
  await f.click('stu-search-more-0')
  assert.deepEqual(f.requests.at(-1),{action:'more',index:0,token:'initial'})
  assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-search-apply').disabled,false)
  assert.equal(f.get('stu-search-page-0').textContent,'1 из 1')
  assert.match(f.get('stu-status').textContent,/Выбор сохранён/)
})

test('slide zoom browses locally, cancels and explicitly picks while retaining other rows and scroll', async()=>{
  const f=fixture()
  await openRefresh(f)
  const kept=f.get('stu-choice-0-1')
  f.get('stu-choice-board').scrollTop=123
  const requests=f.requests.length
  await f.click('stu-choice-zoom-1-0')
  assert.equal(f.get('stu-choice-preview').open,true)
  assert.match(f.get('stu-choice-preview-title').textContent,/Слайд B/)
  assert.equal(f.get('stu-choice-preview-image').src,'data:image/png;base64,AAAA')
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  await f.click('stu-choice-preview-next')
  assert.match(f.get('stu-choice-preview-position').textContent,/2 из 3/)
  await f.get('stu-choice-preview').oncancel({preventDefault(){}})
  assert.equal(f.get('stu-choice-preview').open,false)
  assert.equal(f.get('stu-choice-preview').children.length,0)
  assert.equal(f.get('stu-choice-preview').onkeydown,null)
  assert.equal(f.get('stu-choice-zoom-1-0').focused,true)
  assert.equal(f.get('stu-choice-1-2').attributes['aria-pressed'],'true')
  await f.click('stu-choice-zoom-1-0')
  await f.click('stu-choice-preview-next')
  await f.click('stu-choice-preview-select')
  assert.equal(f.get('stu-choice-1-1').attributes['aria-pressed'],'true')
  assert.equal(kept.attributes['aria-pressed'],'true')
  assert.equal(f.get('stu-choice-board').scrollTop,123)
  assert.equal(f.requests.length,requests)
  assert.ok(f.get('stu-search-options-1').children.includes(f.get('stu-choice-1-1')))
  assert.equal(f.get('stu-choice-1-1').descendants('button').length,0)
})


test('slide preview keyboard navigation stays local and never loads a remote URL', async()=>{
  const f=fixture()
  await f.ui.open()
  stubResponses(f,{compose:{choices:{token:'local',groups:[{label:'Заголовок',query:'Море',
    options:[{id:'one',title:'Фото',preview:'data:image/png;base64,AAAA'},
      {id:'two',title:'Внешнее',preview:'https://example.invalid/photo.jpg'},
      {id:'three',title:'Третье',preview:'data:image/jpeg;base64,BBBB'}]}]}}})
  await compose(f,'Слайд')
  await f.click('stu-choice-zoom-0-1')
  assert.equal(f.get('stu-choice-preview-image').hidden,true)
  assert.ok(!f.get('stu-choice-preview-image').src)
  const dialog=f.get('stu-choice-preview')
  dialog.onkeydown({key:'ArrowRight',preventDefault(){}})
  assert.equal(f.get('stu-choice-preview-image').src,'data:image/jpeg;base64,BBBB')
  assert.equal(f.get('stu-choice-preview-next').disabled,true)
  dialog.onkeydown({key:'ArrowLeft',preventDefault(){}})
  dialog.onkeydown({key:'ArrowLeft',preventDefault(){}})
  assert.equal(f.get('stu-choice-preview-prev').disabled,true)
  await f.click('stu-choice-preview-close')
  assert.equal(dialog.open,false)
  assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'],'false')
  await f.click('stu-choice-0-2')
  assert.equal(f.get('stu-choice-0-2').attributes['aria-pressed'],'true')
})

test('both tabs explain original downloads and retain choices after download failure', async () => {
  for (const mode of ['deck', 'image']) {
    const f = fixture()
    await f.ui.open([], { mode })
    const group = { query: 'Море', options: [{ id: 'one', title: 'Море' }, { id: 'two', title: 'Берег' }] }
    stubResponses(f, {
      compose: { choices: { token: 'original', groups: [group] } },
      apply: () => { throw Error('Не удалось загрузить оригинал') },
    })
    await compose(f, 'Море')
    assert.match(f.get('stu-download-hint').textContent, /оригинал.*сайт/i)
    assert.match(f.get('stu-download-hint').textContent, /превью не встав/i)
    await f.click('stu-choice-0-1')
    await f.click('stu-search-apply')
    assert.equal(f.get('stu-choice-0-1').attributes['aria-pressed'], 'true')
    assert.equal(f.get('stu-search-apply').disabled, false)
    await f.click('stu-choice-0-0')
    assert.equal(f.get('stu-choice-0-0').attributes['aria-pressed'], 'true')
  }
})

test('local color preview opens before applying and cancelling never saves a version', async()=>{
  for (const accept of [false,true]) {
    const f=fixture([image])
    await f.ui.open([image])
    const recolor={object:'стол',token:'color-1',dataUrl:'data:image/png;base64,AAAA',color:'#32934a',anchor:'bottom'}
    const settings={color:'#188140',tolerance:52,points:[]}
    let preview=false
    f.window.demPaintDialog=async (data,apply)=>{
      preview=true
      assert.equal(data.dataUrl,recolor.dataUrl)
      if (accept) await apply(settings)
      return accept
    }
    stubResponses(f,{compose:{recolor,text:'Проверьте выделение'},
      applyRecolor:{item:{...image,id:'new',parentId:image.id},text:'Готово'},discard:{text:'Отменено'}})
    await compose(f,'Измени цвет стола на зелёный')
    assert.ok(preview)
    const changes=f.requests.filter(r=>['applyRecolor','discard'].includes(r.action))
    assert.deepEqual(changes,[accept?{action:'applyRecolor',token:recolor.token,...settings}:{action:'discard',token:recolor.token}])
    assert.equal(f.nodes.has('stu-version-new'),accept)
  }
})

test('the secondary editor can be selected explicitly without starting a replacement search', async()=>{
  const f=fixture([image])
  await f.ui.open([image])
  const offer={token:'edit',queries:['ваза'],editors:[{name:'Локальный редактор',model:'gpt-image-1'}]}
  stubResponses(f,{compose:{offer,text:'Выберите редактор'},applyEditor:{item:{...image,id:'edited',parentId:image.id},text:'Готово'}})
  await compose(f,'Добавь вазу')
  assert.equal(f.requests.filter(x=>x.action==='applyEditor').length,0)
  await f.click('stu-edit-photo')
  assert.deepEqual(f.requests.find(x=>x.action==='applyEditor'),{action:'applyEditor',token:'edit',index:0})
  assert.equal(f.requests.some(x=>x.action==='search'),false)
  assert.ok(f.nodes.has('stu-version-edited'))
})


test('local photo model is gated to an existing image and preserves Alice by default', async () => {
  for (const enabled of [false, true]) {
    const f = fixture([image, deck], [profile])
    f.dem.localPhotoEditor = enabled
    await f.ui.open([image])
    const picker = f.get('stu-compose-model')
    assert.equal(picker.value, 'alice-free')
    assert.equal(picker.options.some(x => x.textContent === 'FLUX.2 klein 4B · локально'), enabled)
    assert.ok(picker.options.some(x => x.textContent === 'text'))
    await f.click('stu-tab-deck')
    assert.equal(f.get('stu-compose-model').options.some(x => x.textContent.includes('klein')), false)
  }
  const f = fixture()
  f.dem.localPhotoEditor = true
  await f.ui.open()
  await f.click('stu-tab-image')
  assert.equal(f.get('stu-compose-model').options.some(x => x.textContent.includes('klein')), false)
})

test('direct local photo editing uses the exact selected model, shows wait guidance and supports cancellation', async () => {
  const f = fixture([image])
  let progress, unsubscribed = 0
  f.dem.onLocalPhotoProgress = fn => { progress = fn; return () => { unsubscribed++ } }
  f.dem.localPhotoEditor = true
  await f.ui.open([image])
  const picker = f.get('stu-compose-model')
  picker.value = JSON.stringify(['dem-flux', 'flux2-klein-4b'])
  picker.onchange()
  assert.equal(f.get('stu-local-photo-help').hidden, false)
  assert.match(f.get('stu-local-photo-help').textContent, /5 ГБ.*подтверждения.*локально.*по-русски/)
  const pending = Promise.withResolvers()
  stubResponses(f, { compose: () => pending.promise, cancel: () => pending.resolve({ text: 'Остановлено' }) })
  const running = compose(f, 'Make the table green')
  await new Promise(setImmediate)
  assert.deepEqual(f.requests.find(x => x.action === 'compose'), {
    action: 'compose', mode: 'image', id: 'im', profile: 'dem-flux', model: 'flux2-klein-4b', prompt: 'Make the table green',
  })
  assert.match(f.get('stu-progress').textContent, /несколько минут/)
  assert.equal(f.get('stu-cancel').hidden, false)
  progress('Загрузка модели: 42%')
  assert.equal(f.get('stu-progress').textContent, 'Загрузка модели: 42%')
  await f.click('stu-cancel')
  progress('Поздний прогресс')
  assert.notEqual(f.get('stu-progress').textContent, 'Поздний прогресс')
  await running
  assert.equal(unsubscribed, 1)
  progress('Снова поздний прогресс')
  assert.notEqual(f.get('stu-progress').textContent, 'Снова поздний прогресс')
  assert.equal(f.get('stu-compose-prompt').value, 'Make the table green')
})

test('offered local photo editor shows local guidance and can be cancelled during a long wait', async () => {
  const f = fixture([image])
  await f.ui.open([image])
  const pending = Promise.withResolvers()
  stubResponses(f, {
    compose: { offer: { token: 'local-offer', queries: ['ваза'], editors: [{ name: 'FLUX.2 klein 4B · локально', model: 'flux2-klein-4b', local: true }] } },
    applyEditor: () => pending.promise,
    cancel: () => pending.resolve({ text: 'Остановлено' }),
  })
  await compose(f, 'Добавь вазу')
  assert.equal(f.get('stu-edit-provider').options[0].textContent, 'FLUX.2 klein 4B · локально')
  const running = f.click('stu-edit-photo')
  await new Promise(setImmediate)
  assert.match(f.get('stu-progress').textContent, /несколько минут/)
  assert.equal(f.get('stu-cancel').hidden, false)
  await f.click('stu-cancel')
  await running
  assert.deepEqual(f.requests.find(x => x.action === 'applyEditor'), { action: 'applyEditor', token: 'local-offer', index: 0 })
})


test('local editor progress ends on completion and provider guidance follows the selection', async () => {
  const f = fixture([image])
  let progress, unsubscribed = 0
  f.dem.onLocalPhotoProgress = fn => { progress = fn; return () => { unsubscribed++ } }
  await f.ui.open([image])
  const pending = Promise.withResolvers()
  stubResponses(f, {
    compose: { offer: { token: 'progress-offer', queries: ['ваза'], editors: [
      { name: 'Cloud', model: 'image' },
      { name: 'FLUX.2 klein 4B · локально', model: 'flux2-klein-4b', local: true },
    ] } },
    applyEditor: () => pending.promise,
  })
  await compose(f, 'Добавь вазу')
  const provider = f.get('stu-edit-provider'), help = f.get('stu-edit-provider-help')
  assert.match(help.textContent, /отправлены облачному редактору/)
  assert.doesNotMatch(help.textContent, /локально/)
  provider.value = '1'
  provider.onchange()
  assert.match(help.textContent, /Фото обрабатывается локально/)
  assert.doesNotMatch(help.textContent, /облачному/)
  const running = f.click('stu-edit-photo')
  await new Promise(setImmediate)
  progress('Проверка файлов модели…')
  assert.equal(f.get('stu-progress').textContent, 'Проверка файлов модели…')
  pending.resolve({ item: { ...image, id: 'local-result', parentId: image.id }, text: 'Готово' })
  await running
  assert.equal(unsubscribed, 1)
  progress('Поздний прогресс')
  assert.notEqual(f.get('stu-progress').textContent, 'Поздний прогресс')
  assert.equal(f.get('stu-progress').hidden, true)
})

test('switching from chat to FLUX sends only the edit, without the prior conversation', async () => {
  const f = fixture([image])
  f.dem.localPhotoEditor = true
  await f.ui.open([image])
  stubResponses(f, { compose: { text:'Какая нужна правка?' } })
  await compose(f, 'Расскажи о своих возможностях')
  const picker = f.get('stu-compose-model')
  picker.value = JSON.stringify(['dem-flux', 'flux2-klein-4b'])
  picker.onchange()
  await compose(f, 'Добавь красное яблоко')
  const request = f.requests.filter(x => x.action === 'compose').at(-1)
  assert.equal(request.profile, 'dem-flux')
  assert.equal(request.prompt, 'Добавь красное яблоко')
})

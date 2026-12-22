'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const source = fs.readFileSync(path.resolve(__dirname, '../connections.js'), 'utf8')
const prefsSource = fs.readFileSync(path.resolve(__dirname, '../alice-ui.js'), 'utf8')
const local = {
  id: 'local', type: 'ollama', name: 'Домашняя Ollama',
  url: 'http://localhost:11434', models: ['qwen', 'llama'], model: 'qwen',
}
const remote = {
  id: 'remote', type: 'openai', name: 'Другая модель',
  url: 'https://example.test/v1', models: ['external'], model: 'external',
}
const alice = {
  id: 'alice', type: 'openai', preset: 'alice', name: 'Алиса AI Pro',
  url: 'https://ai.api.cloud.yandex.net/v1', folderId: 'folder1', hasKey: true,
  model: 'gpt://folder1/aliceai-llm-flash',
  models: ['gpt://folder1/aliceai-llm-flash', 'gpt://folder1/aliceai-llm'],
  labels: {
    'gpt://folder1/aliceai-llm-flash': 'Алиса AI Flash',
    'gpt://folder1/aliceai-llm': 'Алиса AI Pro',
  },
}
const off = { mode: 'off', helperId: 'window', improve: true }
const free = { mode: 'free', helperId: 'window', improve: true }

// Exercise the real renderer handlers with a small DOM and IPC substitute.
function fixture(extra = [], preferences = off) {
  const state = { server: 'remote', model: 'external', alice: structuredClone(preferences) }
  let backend = [local, remote, ...extra], nextId = 1
  const stores = [], saved = [], browsers = [], removals = [], messages = [], probes = []
  let elements = new Map(), rows = [], modelRows = [], html = ''
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch])
  function element(attrs = '') {
    return {
      value: attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? '',
      checked: /\bchecked\b/.test(attrs), hidden: /\bhidden\b/.test(attrs),
      isConnected: true, focus() {},
      querySelector: () => element(),
    }
  }
  const closeHandlers = new Set()
  const dialog = {
    open: false,
    addEventListener(type, fn) { if (type === 'close') closeHandlers.add(fn) },
    removeEventListener() {},
    close() {
      this.open = false
      for (const fn of closeHandlers) fn()
      closeHandlers.clear()
    },
  }
  const get = id => id === '#families .chosen' ? { dataset: { family:'' } } : elements.get(id)
  const dem = {
    async persist() { saved.push(structuredClone(state)) },
    browser(id) { browsers.push(id) },
    async probe(data) { probes.push(data); throw Error('Unexpected request') },
    async store(data) {
      stores.push(structuredClone(data))
      const flash = 'gpt://' + data.folderId + '/aliceai-llm-flash'
      const pro = 'gpt://' + data.folderId + '/aliceai-llm'
      const profile = {
        ...alice, id: data.id || 'alice-' + nextId++,
        model: 'gpt://' + data.folderId + '/' + data.model,
        folderId: data.folderId, models: [flash, pro],
        labels: { [flash]: 'Алиса AI Flash', [pro]: 'Алиса AI Pro' },
      }
      backend = [profile, ...backend.filter(p => p.id !== profile.id)]
      return backend
    },
    async remove(data) {
      removals.push(structuredClone(data))
      backend = backend.filter(p => p.id !== data.id)
      return { profiles: backend }
    },
  }
  const context = vm.createContext({
    state, profiles: backend, dem, dialog, esc, URL,
    locked: () => false, confirm: () => true,
    server: () => vm.runInContext('profiles.find(p => p.id === state.server)', context),
    icon: () => '', update() {}, notify: msg => messages.push(msg), input: { focus() {} },
    persist: async () => dem.persist(),
    feedback: msg => messages.push(msg), verified: '', enabled: false,
    $: get, $$: selector => {
      if (selector === '.saved .entry') return rows
      if (selector === '#modelResults .entry') {
        modelRows = [...get('#modelResults').innerHTML.matchAll(/class="entry fixture"/g)].map(() => element())
        return modelRows
      }
      return []
    },
    click: (id, fn) => { if (get(id)) get(id).onclick = fn },
    popup(title, body) {
      for (const el of elements.values()) el.isConnected = false
      html = body
      elements = new Map([...body.matchAll(/<\w+\b([^>]*\bid="([^"]+)"[^>]*)>/g)]
        .map(([, attrs, id]) => ['#' + id, element(attrs)]))
      rows = [...body.matchAll(/class="entry fixture"/g)].map(() => element())
      dialog.open = true
    },
    entry: (symbol, title, detail) => '<button class="entry fixture">' + esc(title) + esc(detail) + '</button>',
    field: (id, label, value, placeholder, type = 'text') => '<label for="' + id + '">' + label + '</label><input id="' + id + '" type="' + type + '" value="' + esc(value) + '" placeholder="' + esc(placeholder) + '">',
    end: (label, extra = '') => extra + '<button id="ok">' + label + '</button>',
  })
  vm.runInContext(prefsSource, context)
  vm.runInContext(source, context)
  vm.runInContext('vendors = [{ id: "openai", name: "ChatGPT", vendor: "OpenAI" }]', context)
  function open() {
    vm.runInContext('settings()', context)
    assert.ok(get('#alicePro'), 'Alice Pro is a connection destination')
    get('#alicePro').onclick()
  }
  return { state, stores, saved, browsers, removals, messages, probes, dem, get, open,
    openSaved: index => { vm.runInContext('settings()', context); rows[index].onclick() },
    modelRows: () => modelRows, html: () => html, run: script => vm.runInContext(script, context), dialog,
  }
}

test('Connections offer a dedicated Alice AI Pro form alongside Ollama and custom API', () => {
  const f = fixture([alice])
  f.open()
  assert.match(f.html(), /Алиса AI Pro/)
  assert.match(f.html(), /платн/i)
  assert.match(f.html(), /Сохранени[ея][^<]*без[^<]*запрос/i)
  assert.match(f.html(), /AI Studio/)
  assert.match(f.html(), /id="aliceKey" type="password"/)
  assert.equal(f.get('#aliceFolderId').value, '')
  assert.equal(f.get('#aliceKey').value, '')
  assert.equal(f.get('#aliceModel').value, 'aliceai-llm')
  for (const id of ['#aliceMode', '#aliceHelper', '#alicePreview', '#aliceContext', '#aliceImprove'])
    assert.equal(f.get(id), undefined)
  f.get('#aliceConsole').onclick()
  assert.deepEqual(f.browsers, ['alice'])
  f.get('#aliceKey').value = 'unsaved-key'
  const key = f.get('#aliceKey')
  f.get('#back').onclick()
  assert.match(f.html(), /id="connectionsView"/)
  assert.equal(key.value, '')
  assert.equal(f.stores.length, 0)
})

test('Saving a new paid connection selects Pro without touching the old profile or free preference', async () => {
  const f = fixture([alice], free)
  f.open()
  f.get('#aliceFolderId').value = ' folder1 '
  f.get('#aliceKey').value = ' example-key '
  await f.get('#ok').onclick()
  assert.deepEqual(f.stores, [{ id: undefined, preset: 'alice', folderId: 'folder1', key: 'example-key', model: 'aliceai-llm' }])
  assert.deepEqual(f.saved.at(-1), { server: 'alice-1', model: 'gpt://folder1/aliceai-llm', alice: free })
  assert.doesNotMatch(JSON.stringify(f.saved), /example-key/)
  assert.equal(f.get('#aliceKey').value, '')
  assert.equal(f.run('profiles.find(p => p.id === "alice").model'), alice.model)
  assert.deepEqual(f.probes, [])
  assert.equal(f.dialog.open, false)
})

test('A new connection requires its own key even when the folder is already stored', async () => {
  const f = fixture([alice])
  f.open()
  f.get('#aliceFolderId').value = 'folder1'
  await f.get('#ok').onclick()
  assert.equal(f.stores.length, 0)
  assert.equal(f.saved.length, 0)
  assert.match(f.messages.at(-1), /ключ/i)
  assert.equal(f.dialog.open, true)
})

test('A saved Flash profile opens separately and can retain its key while selecting a new model', async () => {
  const f = fixture([alice], off)
  f.openSaved(2)
  assert.equal(f.get('#aliceFolderId').value, 'folder1')
  assert.equal(f.get('#aliceKey').value, '')
  assert.equal(f.get('#aliceModel').value, 'aliceai-llm-flash')
  f.get('#aliceModel').value = 'aliceai-llm'
  await f.get('#ok').onclick()
  assert.deepEqual(f.stores, [{ id: 'alice', preset: 'alice', folderId: 'folder1', key: '', model: 'aliceai-llm' }])
  assert.deepEqual(f.saved.at(-1), { server: 'alice', model: 'gpt://folder1/aliceai-llm', alice: off })
  assert.deepEqual(f.probes, [])
})

test('Changing a saved folder requires a new key', async () => {
  const f = fixture([alice], free)
  f.openSaved(2)
  f.get('#aliceFolderId').value = 'other-folder'
  await f.get('#ok').onclick()
  assert.equal(f.stores.length, 0)
  assert.equal(f.state.server, 'remote')
  assert.match(f.messages.at(-1), /ключ/i)
  f.get('#aliceKey').value = 'replacement-key'
  await f.get('#ok').onclick()
  assert.equal(f.stores[0].id, 'alice')
  assert.equal(f.stores[0].folderId, 'other-folder')
  assert.deepEqual(f.state.alice, free)
})

test('Deleting an active paid Alice profile returns to no selection and preserves free settings', async () => {
  const f = fixture([alice], free)
  f.state.server = alice.id
  f.state.model = alice.model
  f.openSaved(2)
  await f.get('#aliceDelete').onclick()
  assert.deepEqual(f.removals, [{ id: 'alice', signOut: false }])
  assert.deepEqual(f.saved.at(-1), { server: null, model: null, alice: free })
})

test('Failed connection save leaves current selection and free settings intact and allows retry', async () => {
  const f = fixture([], free)
  const original = f.dem.store
  f.dem.store = async () => { throw Error('Ошибка сохранения') }
  f.open()
  f.get('#aliceFolderId').value = 'folder2'
  f.get('#aliceKey').value = 'example-key'
  await f.get('#ok').onclick()
  assert.equal(f.saved.length, 0)
  assert.deepEqual(f.state, { server: 'remote', model: 'external', alice: free })
  assert.equal(f.dialog.open, true)
  assert.match(f.messages.at(-1), /Ошибка сохранения/)
  assert.equal(f.get('#ok').disabled, false)
  f.dem.store = original
  await f.get('#ok').onclick()
  assert.equal(f.state.server, 'alice-1')
  assert.deepEqual(f.state.alice, free)
})

test('The model picker offers saved paid models with the free option disabled', async () => {
  const f = fixture([alice], off)
  f.run('chooseModel()')
  const modelList = f.get('#modelResults').innerHTML
  assert.match(modelList, /Алиса AI Pro/)
  assert.match(modelList, /Алиса AI Flash/)
  assert.doesNotMatch(modelList, /Алиса AI · бесплатно/)
  await f.modelRows().at(-1).onclick()
  assert.deepEqual(f.saved.at(-1), { server: 'alice', model: 'gpt://folder1/aliceai-llm', alice: off })
})

test('Free Alice remains selectable beside paid models and OpenRouter', async () => {
  const router = { ...remote, id:'router', auth:'router', name:'OpenRouter' }
  const f = fixture([router, alice], free)
  f.state.server = router.id
  f.run('chooseModel()')
  assert.equal(f.get('#filterServer').value, '')
  let modelList = f.get('#modelResults').innerHTML
  assert.match(modelList, /Алиса AI · бесплатно/)
  assert.match(modelList, /Алиса AI Pro/)
  assert.match(modelList, /Алиса AI Flash/)
  assert.match(modelList, /OpenRouter/)
  await f.modelRows()[0].onclick()
  assert.deepEqual(f.saved.at(-1), { server: null, model: null, alice: free })
  f.run('chooseModel()')
  await f.modelRows().at(-1).onclick()
  assert.deepEqual(f.saved.at(-1), { server: 'alice', model: 'gpt://folder1/aliceai-llm', alice: free })
  assert.equal(f.run('profiles.length'), 4)
  assert.deepEqual(f.removals, [])
})

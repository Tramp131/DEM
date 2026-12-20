const test = require('node:test')
const assert = require('node:assert/strict')
const { createPresentation, editPresentation, inspectPresentation } = require('../presentation')
const { fflate, PptxGenJS } = require('../vendor/office')

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6fS/YAAAAASUVORK5CYII='
const images = { photo: png }
const unzip = (buffer) => fflate.unzipSync(buffer)
const zip = (parts) => Buffer.from(fflate.zipSync(parts))
const xml = (parts, name) => Buffer.from(parts[name]).toString('utf8')
function alter(buffer, name, transform) {
  const parts = unzip(buffer)
  parts[name] = Buffer.from(transform(xml(parts, name)))
  return zip(parts)
}

async function sample() {
  return createPresentation({
    theme: '166534',
    slides: [
      { title: 'План', body: 'Введение\nСледующий абзац', notes: 'Заметка' },
      { title: 'График', chart: { type: 'bar', labels: ['А', 'Б'], values: [2, 5] } },
      { title: 'Таблица', table: [['Страна', 'Итог'], ['Россия', '42']], image: 'photo' },
    ],
  }, images)
}

test('creates a presentation with paragraphs, local photo, native chart, table and notes', async () => {
  const buffer = await sample()
  assert.ok(Buffer.isBuffer(buffer))
  const deck = inspectPresentation(buffer)
  assert.ok(Math.abs(deck.width / deck.height - 16 / 9) < 0.01)
  assert.deepEqual(deck.slides.map(s => s.title), ['План', 'График', 'Таблица'])
  assert.deepEqual(deck.slides[0].texts, ['План', 'Введение', 'Следующий абзац'])
  assert.ok(deck.slides[2].texts.includes('Россия'))
  assert.ok(deck.slides[2].texts.includes('42'))
  assert.equal(deck.slides[2].elements.find(e => e.type === 'image').dataUrl, png)
  const title = deck.slides[0].elements.find(e => e.text === 'План')
  assert.ok(title.w > 0 && title.h > 0 && title.x >= 0 && title.y >= 0)
  assert.ok(title.fontSize >= 20)
  const parts = unzip(buffer)
  assert.ok(Object.keys(parts).some(k => /^ppt\/charts\/chart\d+\.xml$/.test(k)))
  assert.ok(Object.keys(parts).some(k => /^ppt\/embeddings\/.*\.xlsx$/.test(k)))
  assert.ok(Object.keys(parts).some(k => /notesSlide\d+\.xml$/.test(k) && xml(parts, k).includes('Заметка')))
})

test('replaces an individual paragraph and styles it without changing unrelated slide or master parts', async () => {
  const original = await sample()
  const before = unzip(original)
  const edited = await editPresentation(original, [
    { op: 'replace', slide: 0, index: 1, text: 'Изменено <&>' },
    { op: 'style', slide: 0, index: 1, color: 'B91C1C', fontSize: 24, bold: true },
  ])
  const after = unzip(edited)
  assert.deepEqual(inspectPresentation(edited).slides[0].texts, ['План', 'Изменено <&>', 'Следующий абзац'])
  const changed = inspectPresentation(edited).slides[0].elements.find(e => e.text === 'Изменено <&>')
  assert.equal(changed.color, 'B91C1C')
  assert.equal(changed.fontSize, 24)
  assert.equal(changed.bold, true)
  for (const name of Object.keys(before)) {
    if (name !== 'ppt/slides/slide1.xml') assert.deepEqual(after[name], before[name], name)
  }
  assert.deepEqual(inspectPresentation(original).slides[0].texts, ['План', 'Введение', 'Следующий абзац'])
})

test('moves and deletes slides in order, and appends a native slide with chart, notes and photo', async () => {
  const original = await sample()
  const buffer = await editPresentation(original, [
    { op: 'move', slide: 2, to: 0 },
    { op: 'delete', slide: 1 },
    { op: 'add', slideData: { title: 'Новый', bullets: ['Один', 'Два'], image: 'photo', chart: { type: 'line', labels: ['2025', '2026'], values: [4, 8] }, notes: 'Дополнительная заметка' } },
  ], images)
  const deck = inspectPresentation(buffer)
  assert.deepEqual(deck.slides.map(s => s.title), ['Таблица', 'График', 'Новый'])
  assert.ok(deck.slides[2].texts.includes('Два'))
  assert.ok(deck.slides[2].elements.some(e => e.type === 'image' && e.dataUrl === png))
  const parts = unzip(buffer)
  assert.equal(Object.keys(parts).filter(k => /^ppt\/charts\/chart\d+\.xml$/.test(k)).length, 2)
  assert.ok(Object.keys(parts).some(k => /notesSlide\d+\.xml$/.test(k) && xml(parts, k).includes('Дополнительная заметка')))
})

test('adds a local image at specified normalized coordinates in an imported custom-sized deck', async () => {
  const pptx = new PptxGenJS()
  pptx.defineLayout({ name: 'custom', width: 10, height: 5 })
  pptx.layout = 'custom'
  const slide = pptx.addSlide()
  slide.addText('Чужой шаблон', { x: 1, y: 1, w: 5, h: 1, color: '123456' })
  const original = await pptx.write({ outputType: 'nodebuffer' })
  const buffer = await editPresentation(original, [{ op: 'image', slide: 0, image: 'photo', x: 0.2, y: 0.3, w: 0.4, h: 0.5 }], images)
  const deck = inspectPresentation(buffer)
  assert.ok(Math.abs(deck.width / deck.height - 2) < 0.005)
  const photo = deck.slides[0].elements.find(e => e.type === 'image')
  assert.equal(photo.dataUrl, png)
  for (const [k, v] of Object.entries({ x: 0.2, y: 0.3, w: 0.4, h: 0.5 })) assert.ok(Math.abs(photo[k] - v) < 0.0001, k)
  assert.ok(deck.slides[0].texts.includes('Чужой шаблон'))
})

test('keeps individual objects and multiple source text runs when changing their paragraphs', async () => {
  const pptx = new PptxGenJS()
  const slide = pptx.addSlide()
  slide.addText([{ text: 'Уже ', options: { color: '123456' } }, { text: 'существует', options: { bold: true } }], { x: 1, y: 1, w: 5, h: 1 })
  slide.addText('Следующий текст', { x: 2, y: 3, w: 4, h: 1 })
  const original = await pptx.write({ outputType: 'nodebuffer' })
  assert.deepEqual(inspectPresentation(original).slides[0].texts, ['Уже существует', 'Следующий текст'])
  const result = await editPresentation(original, [{ op: 'replace', slide: 0, index: 0, text: 'Новые слова' }])
  assert.deepEqual(inspectPresentation(result).slides[0].texts, ['Новые слова', 'Следующий текст'])
  const parsed = xml(unzip(result), 'ppt/slides/slide1.xml')
  assert.match(parsed, /123456/)
  assert.match(parsed, /b="1"/)
})

test('rejects invalid model inputs before creating or modifying a file', async () => {
  await assert.rejects(createPresentation({ slides: [] }))
  await assert.rejects(createPresentation({ slides: [{ title: 'Фото', image: 'https://example.test/x.png' }] }, images))
  await assert.rejects(createPresentation({ slides: [{ title: 'Foo', image: 'abc' }] }, { abc: 'file:///etc/passwd' }))
  await assert.rejects(createPresentation({ slides: [{ title: 'График', chart: { type: 'pie', labels: ['a'], values: [NaN] } }] }))
  const original = await createPresentation({ slides: [{ title: 'Тест' }] })
  for (const operations of [
    [{ op: 'delete', slide: 0 }],
    [{ op: 'move', slide: 0, to: -1 }],
    [{ op: 'replace', slide: '0', index: 0, text: 'x' }],
    [{ op: 'replace', slide: 0, index: 100, text: 'x' }],
    [{ op: 'style', slide: 0, index: 0, color: 'url(https://example.test)' }],
    [{ op: 'image', slide: 0, image: 'photo', x: 0.9, w: 0.8 }],
    [{ op: 'send', url: 'https://example.test' }],
  ]) await assert.rejects(editPresentation(original, operations, images))
})

test('blocks archive traversal, macro or active objects, DTD and external image relationships', async () => {
  const original = await createPresentation({ slides: [{ title: 'План', image: 'photo' }] }, images)
  for (const key of ['../outside.txt', 'ppt/%2e%2e/vbaProject.bin', 'ppt/vbaProject.bin', 'ppt/activeX/activeX1.bin']) {
    const parts = unzip(original)
    parts[key] = Buffer.from('payload')
    assert.throws(() => inspectPresentation(zip(parts)), key)
  }
  const slide = 'ppt/slides/slide1.xml'
  const rels = 'ppt/slides/_rels/slide1.xml.rels'
  const dtd = alter(original, slide, s => s.replace(/(<\?xml[^?]+\?>)/, '$1<!DOCTYPE p:sld [<!ENTITY x SYSTEM "file:///etc/passwd">]>'))
  assert.throws(() => inspectPresentation(dtd))
  const remoteImage = alter(original, rels, s => s.replace(/Target="\.\.\/media\/[^\"]+"/, 'Target="https://example.test/photo.png" TargetMode="External"'))
  assert.throws(() => inspectPresentation(remoteImage))
  const outside = alter(original, rels, s => s.replace(/Target="\.\.\/media\/[^\"]+"/, 'Target="../../../../outside.png"'))
  assert.throws(() => inspectPresentation(outside))
})

test('ordinary hyperlinks are preserved and are never followed when inspecting or editing', async () => {
  const pptx = new PptxGenJS()
  pptx.addSlide().addText('Ссылка', { x: 1, y: 1, w: 2, h: 1, hyperlink: { url: 'https://example.invalid' } })
  const original = await pptx.write({ outputType: 'nodebuffer' })
  assert.deepEqual(inspectPresentation(original).slides[0].texts, ['Ссылка'])
  const edited = await editPresentation(original, [{ op: 'replace', slide: 0, index: 0, text: 'Новая ссылка' }])
  assert.match(xml(unzip(edited), 'ppt/slides/_rels/slide1.xml.rels'), /https:\/\/example\.invalid/)
})

test('blocks deceptive ZIP size metadata and truncated input', async () => {
  const original = await createPresentation({ slides: [{ title: 'План' }] })
  const buffer = Buffer.from(original)
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const central = buffer.readUInt32LE(end + 16)
  buffer.writeUInt32LE(0x7fffffff, central + 24)
  assert.throws(() => inspectPresentation(buffer))
  assert.throws(() => inspectPresentation(original.subarray(0, original.length - 12)))
  assert.throws(() => inspectPresentation(Buffer.from('not a zip file')))
})

test('duplicates a slide independently and replaces only the selected copy photo', async () => {
  const original = await sample()
  // JPEG bytes are not needed for this regression: another PNG payload with the same dimensions.
  const second = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg=='
  const edited = await editPresentation(original, [
    { op: 'duplicate', slide: 2, to: 0 },
    { op: 'replace', slide: 0, index: 0, text: 'Копия' },
    { op: 'replaceImage', slide: 0, index: 0, image: 'second' },
  ], { second })
  const deck = inspectPresentation(edited)
  assert.deepEqual(deck.slides.map(s => s.title), ['Копия', 'План', 'График', 'Таблица'])
  assert.equal(deck.slides[0].elements.find(e => e.type === 'image').dataUrl, second)
  assert.equal(deck.slides[3].elements.find(e => e.type === 'image').dataUrl, png)
})

test('enforces the actual inflated length even when both ZIP headers agree on a forged size', async () => {
  const original = await createPresentation({ slides: [{ title: 'План' }] })
  const parts = unzip(original)
  parts['docProps/padding.txt'] = Buffer.alloc(1024 * 1024, 65)
  const buffer = zip(parts)
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  let at = buffer.readUInt32LE(end + 16)
  while (buffer.readUInt32LE(at) === 0x02014b50) {
    const n = buffer.readUInt16LE(at + 28), extra = buffer.readUInt16LE(at + 30), comment = buffer.readUInt16LE(at + 32)
    if (buffer.toString('utf8', at + 46, at + 46 + n) === 'docProps/padding.txt') {
      buffer.writeUInt32LE(1, at + 24)
      buffer.writeUInt32LE(1, buffer.readUInt32LE(at + 42) + 22)
      assert.throws(() => inspectPresentation(buffer))
      return
    }
    at += 46 + n + extra + comment
  }
  assert.fail('ZIP fixture did not contain the tested entry')
})

test('rejects unknown embedded packages and active links inside a chart workbook', async () => {
  const original = await sample()
  const parts = unzip(original)
  parts['ppt/embeddings/hidden.dat'] = Buffer.from('embedded application')
  assert.throws(() => inspectPresentation(zip(parts)))
  const name = Object.keys(parts).find(k => k.endsWith('.xlsx'))
  delete parts['ppt/embeddings/hidden.dat']
  const xlsx = unzip(parts[name])
  xlsx['xl/_rels/workbook.xml.rels'] = Buffer.from(xml(xlsx, 'xl/_rels/workbook.xml.rels').replace('</Relationships>', '<Relationship Id="malicious" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" TargetMode="External" Target="https://example.invalid/data"/></Relationships>'))
  parts[name] = zip(xlsx)
  assert.throws(() => inspectPresentation(zip(parts)))
})

test('previews short paragraphs next to one another inside a larger text box', async () => {
  const buffer = await createPresentation({ slides: [{ title: 'План', body: 'Первая строка\nВторая строка' }] })
  const texts = inspectPresentation(buffer).slides[0].elements.filter(e => e.type === 'text')
  const first = texts.find(e => e.text === 'Первая строка'), second = texts.find(e => e.text === 'Вторая строка')
  assert.ok(second.y > first.y)
  assert.ok(second.y - first.y < 0.15, 'text begins on adjacent lines, not distant parts of a box')
})

test('does not leave a deleted slide or its unshared notes in the output archive', async () => {
  const original = await sample()
  const edited = await editPresentation(original, [{ op: 'delete', slide: 0 }])
  const parts = unzip(edited)
  assert.equal(parts['ppt/slides/slide1.xml'], undefined)
  assert.equal(parts['ppt/notesSlides/notesSlide1.xml'], undefined)
  assert.deepEqual(inspectPresentation(edited).slides.map(s => s.title), ['График', 'Таблица'])
})

test('previews signed chart data without reflecting negative bars or drawing pies as identical bars', async () => {
  const slides = [
    { title: 'Столбцы', chart: { type: 'bar', labels: ['Падение', 'Рост'], values: [-3, 5] } },
    { title: 'Линия', chart: { type: 'line', labels: ['Начало', 'Конец'], values: [4, -2] } },
    { title: 'Доли', chart: { type: 'pie', labels: ['А', 'Б'], values: [1, 3] } },
  ]
  const deck = inspectPresentation(await createPresentation({ slides }))
  const barLabels = deck.slides[0].elements.filter(e => e.type === 'text')
  const loss = barLabels.find(e => e.text === '-3'), profit = barLabels.find(e => e.text === '5')
  assert.ok(loss && profit && loss.y > profit.y)
  const lineLabels = deck.slides[1].elements.filter(e => e.type === 'text')
  assert.ok(lineLabels.some(e => e.text === '4') && lineLabels.some(e => e.text === '-2'))
  const pieLabels = deck.slides[2].elements.filter(e => e.type === 'text')
  assert.ok(pieLabels.some(e => e.text.includes('А') && e.text.includes('1') && e.text.includes('25%')))
  assert.ok(pieLabels.some(e => e.text.includes('Б') && e.text.includes('3') && e.text.includes('75%')))
})

test('simplifies oversized charts explicitly with a count and signed data labels', async () => {
  const labels = Array.from({ length: 50 }, (_, i) => `Месяц ${i + 1}`)
  const values = labels.map((_, i) => i - 10)
  const deck = inspectPresentation(await createPresentation({ slides: [{ title: 'Данные', chart: { type: 'line', labels, values } }] }))
  const preview = deck.slides[0].elements.filter(e => e.type === 'text').map(e => e.text)
  assert.ok(preview.some(s => s.includes('50')))
  assert.ok(preview.some(s => s.includes('Месяц 1') && s.includes('-10')))
})

test('new slides use the existing presentation title accent', async () => {
  const original = await createPresentation({ slides: [{ title: 'Первый' }], theme: '166534' })
  const edited = await editPresentation(original, [{ op: 'add', slideData: { title: 'Второй' } }])
  const titleColors = inspectPresentation(edited).slides.map(s => s.elements.find(e => e.text === s.title).color)
  assert.deepEqual(titleColors, ['166534', '166534'])
})

test('inspection, one-slide preview and text-only outline return the same slide order and image indices', async () => {
  const buffer = await sample()
  const full = inspectPresentation(buffer)
  assert.deepEqual(inspectPresentation(buffer, { mode: 'inspect' }), { width: full.width, height: full.height, count: 3 })
  assert.deepEqual(inspectPresentation(buffer, { mode: 'preview', slide: 2 }), { width: full.width, height: full.height, count: 3, slide: full.slides[2] })
  assert.deepEqual(inspectPresentation(buffer, { mode: 'outline' }), full.slides.map((s, slide) => ({ slide, texts: s.texts, images: slide === 2 ? [0] : [] })))
  for (const slide of [-1, 3, '1', 1.5, undefined]) assert.throws(() => inspectPresentation(buffer, { mode: 'preview', slide }))
  assert.throws(() => inspectPresentation(buffer, { mode: 'unknown' }))
  const malformed = alter(buffer, 'ppt/slides/slide2.xml', () => '<invalid/>' )
  for (const options of [{ mode: 'inspect' }, { mode: 'outline' }, { mode: 'preview', slide: 0 }]) assert.throws(() => inspectPresentation(malformed, options))
})

test('metadata and outline do not build repeated large image payloads; previews stay bounded', async () => {
  const original = await createPresentation({ slides: [{ title: 'План', image: 'photo' }, { title: 'Второй' }] }, images)
  const parts = unzip(original)
  const image = Object.keys(parts).find(k => k.startsWith('ppt/media/') && k.endsWith('.png'))
  const source = Buffer.from(parts[image])
  const { crc32 } = require('node:zlib')
  const payload = Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(1024 * 1024, 65)])
  const chunk = Buffer.alloc(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write('tEXt', 4)
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  parts[image] = Buffer.concat([source.subarray(0, -12), chunk, source.subarray(-12)])
  const first = xml(parts, 'ppt/slides/slide1.xml')
  const pic = first.match(/<p:pic>[\s\S]*?<\/p:pic>/)[0]
  const clones = Array.from({ length: 28 }, (_, i) => pic.replace(/(<p:cNvPr id=")\d+/, '$1' + (100 + i)))
  parts['ppt/slides/slide1.xml'] = Buffer.from(first.replace('</p:spTree>', clones.join('') + '</p:spTree>'))
  const buffer = zip(parts)
  assert.equal(inspectPresentation(buffer, { mode: 'inspect' }).count, 2)
  assert.equal(inspectPresentation(buffer, { mode: 'outline' })[0].images.length, 29)
  assert.equal(inspectPresentation(buffer, { mode: 'preview', slide: 1 }).slide.title, 'Второй')
  assert.throws(() => inspectPresentation(buffer, { mode: 'preview', slide: 0 }), /слишком|превыш/i)
  assert.throws(() => inspectPresentation(buffer), /слишком|превыш/i)
  const { officeTask } = require('../presentation-worker')
  assert.equal((await officeTask({ action: 'inspect', data: buffer })).count, 2)
  assert.equal((await officeTask({ action: 'outline', data: buffer }))[0].images.length, 29)
  assert.equal((await officeTask({ action: 'preview', data: buffer, slide: 1 })).slide.title, 'Второй')
  await assert.rejects(officeTask({ action: 'pdf', data: buffer }), /слишком|превыш/i)
})

function printerFixture(buffer, { name = 'ppt/printerSettings/printerSettings1.bin', type = 'application/vnd.openxmlformats-officedocument.presentationml.printerSettings', relation = 'printerSettings', bytes = Buffer.alloc(32) } = {}) {
  const parts = unzip(buffer)
  parts[name] = bytes
  parts['[Content_Types].xml'] = Buffer.from(xml(parts, '[Content_Types].xml').replace('</Types>', `<Override PartName="/${name}" ContentType="${type}"/></Types>`))
  if (relation) {
    parts['ppt/_rels/presentation.xml.rels'] = Buffer.from(xml(parts, 'ppt/_rels/presentation.xml.rels').replace('</Relationships>', `<Relationship Id="printer" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${relation}" Target="${name.replace(/^ppt\//, '')}"/></Relationships>`))
  }
  return zip(parts)
}

test('preserves ordinary passive native PowerPoint printer settings, rejects disguised and oversized binary parts', async () => {
  const original = await createPresentation({ slides: [{ title: 'План' }] })
  const valid = printerFixture(original)
  assert.equal(inspectPresentation(valid, { mode: 'inspect' }).count, 1)
  const edited = await editPresentation(valid, [{ op: 'replace', slide: 0, index: 0, text: 'Новый план' }])
  assert.deepEqual(unzip(edited)['ppt/printerSettings/printerSettings1.bin'], unzip(valid)['ppt/printerSettings/printerSettings1.bin'])
  for (const options of [
    { name: 'ppt/other/printerSettings1.bin' },
    { type: 'application/octet-stream' },
    { relation: null },
    { relation: 'image' },
    { bytes: Buffer.alloc(2 * 1024 * 1024) },
  ]) assert.throws(() => inspectPresentation(printerFixture(original, options), { mode: 'inspect' }))
})

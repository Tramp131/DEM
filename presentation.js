const path = require('node:path').posix
const { inflateRawSync, crc32 } = require('node:zlib')
const { PptxGenJS, DOMParser, XMLSerializer, fflate } = require('./vendor/office')

const MiB = 1024 * 1024
const MAX_FILE = 32 * MiB
const MAX_EXPANDED = 128 * MiB
const MAX_PART = 32 * MiB
const MAX_XML = 6 * MiB
const MAX_ENTRIES = 4000
const MAX_SLIDES = 100
const MAX_OPERATIONS = 200
const MAX_RETURN_BYTES = 28 * MiB
const MAX_RETURN_ENTRIES = 20000
const MAX_PRINTER_SETTINGS = MiB
const SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
const PRESENTATION_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'
const PRINTER_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.printerSettings'
const PRINTER_PART = /^ppt\/printerSettings\/printerSettings[1-9]\d{0,3}\.bin$/
const EMU = 914400
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
const SP = 'http://purl.oclc.org/ooxml/presentationml/main'
const SA = 'http://purl.oclc.org/ooxml/drawingml/main'
const SR = 'http://purl.oclc.org/ooxml/officeDocument/relationships'

function fail(message) { throw new Error(message) }
function requireThat(condition, message = 'Некорректная презентация PPTX') {
  if (!condition) fail(message)
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value) }
function text(value, max = 12000) {
  requireThat(typeof value === 'string' && value.length <= max && !/[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF]/u.test(value), 'Некорректный или слишком длинный текст')
  return value
}
function hex(color) {
  requireThat(typeof color === 'string' && /^[a-f0-9]{6}$/i.test(color), 'Некорректный цвет (ожидается RRGGBB)')
  return color.toUpperCase()
}
function number(value, min, max) {
  requireThat(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max, 'Некорректное числовое значение')
  return value
}
function index(value, length) {
  requireThat(Number.isInteger(value) && value >= 0 && value < length, 'Недопустимый индекс')
  return value
}
function list(value, limit) {
  requireThat(Array.isArray(value) && value.length <= limit, 'Слишком большой или некорректный список')
  return value
}
function decoded(value) {
  try { return decodeURIComponent(value) } catch { fail('Некорректный путь в PPTX') }
}
function safePartName(name) {
  requireThat(name.length && name.length <= 1024 && !/[\\:?#\x00-\x1f\x7f]/.test(name) && !name.startsWith('/'), 'Небезопасный путь в PPTX')
  const pieces = name.replace(/\/$/, '').split('/')
  for (const piece of pieces) {
    const plain = decoded(piece)
    requireThat(piece && plain !== '.' && plain !== '..' && !/[\\/:?#\x00-\x1f\x7f]/.test(plain), 'Небезопасный путь в PPTX')
  }
  return name
}
function decodeBytes(buffer, encoding = 'utf-8') {
  try { return new TextDecoder(encoding, { fatal: true }).decode(buffer) } catch { fail('Некорректная кодировка PPTX') }
}

// Read and validate the central directory first. Inflate each entry into an explicitly
// bounded buffer regardless of the advertised ZIP sizes, and verify lengths and CRC.
function unzip(buffer, budget) {
  requireThat(Buffer.isBuffer(buffer) && buffer.length >= 22 && buffer.length <= MAX_FILE, 'Повреждённый или слишком большой файл PPTX')
  let end = buffer.length - 22
  for (; end >= Math.max(0, buffer.length - 65557); end--) {
    if (buffer.readUInt32LE(end) === 0x06054b50 && end + 22 + buffer.readUInt16LE(end + 20) === buffer.length) break
  }
  requireThat(end >= 0 && end >= buffer.length - 65557)
  const count = buffer.readUInt16LE(end + 10)
  const central = buffer.readUInt32LE(end + 16)
  requireThat(!buffer.readUInt16LE(end + 4) && !buffer.readUInt16LE(end + 6) && buffer.readUInt16LE(end + 8) === count && count && count <= MAX_ENTRIES)
  requireThat(central <= end && central + buffer.readUInt32LE(end + 12) === end)
  const entries = []
  const names = new Set()
  let at = central
  for (let i = 0; i < count; i++) {
    requireThat(at + 46 <= end && buffer.readUInt32LE(at) === 0x02014b50)
    const flags = buffer.readUInt16LE(at + 8), method = buffer.readUInt16LE(at + 10)
    const crc = buffer.readUInt32LE(at + 16), compressed = buffer.readUInt32LE(at + 20), size = buffer.readUInt32LE(at + 24)
    const n = buffer.readUInt16LE(at + 28), extra = buffer.readUInt16LE(at + 30), comment = buffer.readUInt16LE(at + 32)
    const local = buffer.readUInt32LE(at + 42), attrs = buffer.readUInt32LE(at + 38)
    requireThat(at + 46 + n + extra + comment <= end && !buffer.readUInt16LE(at + 34))
    requireThat((flags & ~0x080e) === 0 && (method === 0 || method === 8) && ((attrs >>> 16) & 0xf000) !== 0xa000, 'Неподдерживаемый тип записи ZIP')
    const rawName = buffer.subarray(at + 46, at + 46 + n)
    const name = safePartName(decodeBytes(rawName))
    const canonical = decoded(name).toLowerCase()
    requireThat(!names.has(canonical), 'Дублирующиеся части PPTX')
    names.add(canonical)
    const limit = PRINTER_PART.test(name) ? MAX_PRINTER_SETTINGS : /\.(?:xml|rels|svg|vml)$/i.test(name) ? MAX_XML : MAX_PART
    requireThat(size <= limit && size <= budget.bytes && (method !== 0 || compressed === size), 'Превышен размер распакованной презентации')
    budget.bytes -= size
    requireThat(local + 30 <= central && buffer.readUInt32LE(local) === 0x04034b50 && buffer.readUInt16LE(local + 6) === flags && buffer.readUInt16LE(local + 8) === method)
    const ln = buffer.readUInt16LE(local + 26), le = buffer.readUInt16LE(local + 28)
    const start = local + 30 + ln + le
    requireThat(start <= central && compressed <= central - start && rawName.equals(buffer.subarray(local + 30, local + 30 + ln)))
    let last = start + compressed
    if (flags & 8) {
      if (last + 4 <= central && buffer.readUInt32LE(last) === 0x08074b50) last += 4
      requireThat(last + 12 <= central && buffer.readUInt32LE(last) === crc && buffer.readUInt32LE(last + 4) === compressed && buffer.readUInt32LE(last + 8) === size)
      last += 12
    } else {
      requireThat(buffer.readUInt32LE(local + 14) === crc && buffer.readUInt32LE(local + 18) === compressed && buffer.readUInt32LE(local + 22) === size)
    }
    requireThat(!name.endsWith('/') || size === 0)
    entries.push({ name, local, start, compressed, size, method, crc, last })
    at += 46 + n + extra + comment
  }
  requireThat(at === end)
  entries.sort((a, b) => a.local - b.local)
  let last = 0
  const parts = Object.create(null)
  for (const e of entries) {
    requireThat(e.local >= last, 'Перекрывающиеся записи ZIP')
    last = e.last
    const data = buffer.subarray(e.start, e.start + e.compressed)
    let result
    try {
      result = e.method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: Math.max(1, e.size) })
    } catch { fail('Повреждённая или слишком большая запись ZIP') }
    requireThat(result.length === e.size && crc32(result) === e.crc, 'Повреждённая запись ZIP')
    parts[e.name] = result
  }
  return parts
}

function xmlSource(bytes) {
  requireThat(bytes.length <= MAX_XML, 'Слишком крупная часть XML')
  const be = bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[1] === 60
  const le = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 60 && bytes[1] === 0
  return decodeBytes(bytes, be ? 'utf-16be' : le ? 'utf-16le' : 'utf-8')
}
function parseXML(bytes, budget) {
  const source = xmlSource(bytes)
  requireThat(!/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source), 'В презентации запрещены DTD и внешние сущности')
  // Limit XML depth and lexical tag count before asking the DOM parser to allocate nodes.
  let depth = 0, tags = 0, cursor = -1
  while ((cursor = source.indexOf('<', cursor + 1)) !== -1) {
    if (source.startsWith('<!--', cursor) || source.startsWith('<![CDATA[', cursor)) {
      const marker = source.startsWith('<!--', cursor) ? '-->' : ']]>'
      cursor = source.indexOf(marker, cursor + 3)
      requireThat(cursor !== -1)
      cursor += 2
      continue
    }
    if (source.startsWith('<?', cursor)) {
      requireThat(cursor === 0 && /^<\?xml\s/i.test(source), 'Не поддерживаются инструкции XML')
      cursor = source.indexOf('?>', cursor + 2)
      requireThat(cursor !== -1)
      cursor++
      continue
    }
    requireThat(source[cursor + 1] !== '!')
    let quoted = '', end = cursor + 1
    for (; end < source.length; end++) {
      const c = source[end]
      if (quoted) { if (c === quoted) quoted = '' }
      else if (c === '"' || c === "'") quoted = c
      else if (c === '>') break
      else requireThat(c !== '<')
    }
    requireThat(end < source.length)
    if (source[cursor + 1] === '/') depth--
    else if (source[end - 1] !== '/') depth++
    requireThat(depth >= 0 && depth <= 80 && ++tags <= 120000, 'Слишком сложная структура XML')
    cursor = end
  }
  if (budget) {
    budget.tags -= tags
    requireThat(budget.tags >= 0, 'Слишком сложная структура презентации')
  }
  let invalid = false, node
  try {
    node = new DOMParser({ onError: () => { invalid = true } }).parseFromString(source, 'application/xml')
  } catch { fail('Некорректный XML в презентации') }
  requireThat(!invalid && node.documentElement && !node.doctype, 'Некорректный XML в презентации')
  return node
}
function* walk(node) {
  if (!node) return
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) { yield child; yield* walk(child) }
  }
}
function children(node, name) {
  const found = []
  if (node) for (let p = node.firstChild; p; p = p.nextSibling) if (p.nodeType === 1 && (!name || p.localName === name)) found.push(p)
  return found
}
function child(node, name) { return children(node, name)[0] }
function descendants(node, name, ns) { return [...walk(node)].filter(p => p.localName === name && (!ns || p.namespaceURI === ns)) }
function attr(node, name) { return node?.getAttribute(name) || '' }
function relAttr(node, name) { return node?.getAttributeNS(R, name) || node?.getAttributeNS(SR, name) || '' }
function typeName(type) { return type.substring(type.lastIndexOf('/') + 1) }
function relPath(owner) { return owner ? path.join(path.dirname(owner), '_rels', path.basename(owner) + '.rels') : '_rels/.rels' }
function ownerOf(rels) {
  if (rels === '_rels/.rels') return ''
  const match = /^(.*?)(?:\/)?_rels\/([^/]+)\.rels$/i.exec(rels)
  requireThat(match, 'Некорректные связи PPTX')
  return path.join(match[1], match[2])
}
function resolveTarget(owner, target, parts) {
  requireThat(target && !/[\\:?#\x00-\x20\x7f]/.test(target) && !target.startsWith('//'), 'Небезопасная связь в PPTX')
  const stack = target.startsWith('/') ? [] : path.dirname(owner).split('/').filter(p => p !== '.')
  for (const raw of target.replace(/^\//, '').split('/')) {
    const name = decoded(raw)
    requireThat(raw && !/[\\/:?#\x00-\x1f\x7f]/.test(name), 'Небезопасная связь в PPTX')
    if (name === '..') {
      requireThat(raw === '..' && stack.length, 'Связь выходит за пределы PPTX')
      stack.pop()
    } else if (name === '.') requireThat(raw === '.', 'Небезопасная связь в PPTX')
    else stack.push(raw)
  }
  const name = safePartName(stack.join('/'))
  const decodedName = decoded(name)
  const result = Object.hasOwn(parts, name) ? name : decodedName
  requireThat(Object.hasOwn(parts, result) && !result.endsWith('/'), 'Отсутствует связанная часть PPTX')
  return result
}
function activePart(name, type = '') {
  return /(?:^|\/)(?:vba[^/]*|activex|ctrlprops|customui|webextensions?|externallinks?|macrosheets?|_xmlsignatures)(?:\/|\.|$)/i.test(name) || /(?:macroenabled|vbaproject|activex|oleobject|webextension|externallink|macrosheet)/i.test(type)
}
function inspectXMLSafety(root, workbook = false) {
  const svg = root.localName === 'svg'
  for (const node of [root, ...walk(root)]) {
    const name = node.localName.toLowerCase()
    requireThat(!/^(?:oleobj|oleobject|controls?|activex|ddelink|ddeserver|externalbook|externallink|webextension|script|foreignobject)$/.test(name), 'Презентация содержит активные компоненты')
    if (svg) requireThat(!/^(?:animate|animatemotion|animatetransform|set)$/.test(name), 'SVG содержит активное действие')
    if (workbook && /^(?:f|calculatedcolumnformula|totalsrowformula|definedname)$/i.test(name) && /spreadsheetml/.test(node.namespaceURI || '')) fail('Встроенная таблица содержит формулы')
    for (let i = 0; i < node.attributes.length; i++) {
      const item = node.attributes.item(i), value = item.value.trim()
      if (item.localName === 'action' && /^ppaction:/i.test(value)) requireThat(/^ppaction:\/\/(?:hlinksldjump|hlinkshowjump|customshow|noaction)(?:\?|$)/i.test(value), 'Презентация содержит активное действие')
      if (['href', 'src'].includes(item.localName) && /(?:vml|xinclude)/i.test(node.namespaceURI || '')) requireThat(!value || value.startsWith('#'), 'Презентация содержит внешние ресурсы')
      if (svg) {
        requireThat(!/^on/i.test(item.localName) && !(item.localName === 'href' && !value.startsWith('#')) && !/url\(\s*['"]?(?!#)[^)]/i.test(value.replace(/url\(\s*['"]?#[\w.-]+['"]?\s*\)/gi, '')), 'SVG содержит активную или внешнюю ссылку')
        requireThat(item.localName !== 'base' && !(item.localName === 'style' && /[@\\]/.test(value)), 'SVG содержит внешние ресурсы')
      }
    }
    if (svg && name === 'style') requireThat(!/[@\\]|url\(/i.test(node.textContent), 'SVG содержит внешний стиль')
  }
}
function emptyRelations() { return parseXML(Buffer.from(`<Relationships xmlns="${REL}"/>`)) }
function freshBudget() { return { bytes: MAX_EXPANDED, tags: 750000 } }

class Package {
  constructor(buffer, budget = freshBudget(), workbook = false) {
    this.parts = unzip(buffer, budget)
    this.partBytes = Object.values(this.parts).reduce((sum, bytes) => sum + bytes.length, 0)
    this.docs = new Map()
    this.dirty = new Set()
    this.slideParts = new Set()
    this.types = this.doc('[Content_Types].xml')
    requireThat(this.types.documentElement.namespaceURI === CT && this.types.documentElement.localName === 'Types')
    this.defaults = new Map()
    this.overrides = new Map()
    for (const entry of children(this.types.documentElement)) {
      const type = attr(entry, 'ContentType')
      requireThat(type && !activePart('', type), 'Презентация содержит активные компоненты или макросы')
      if (entry.localName === 'Default') {
        const ext = attr(entry, 'Extension').toLowerCase()
        requireThat(/^[a-z0-9]+$/.test(ext) && !this.defaults.has(ext), 'Некорректный тип части PPTX')
        this.defaults.set(ext, type)
      } else {
        requireThat(entry.localName === 'Override' && attr(entry, 'PartName').startsWith('/'))
        const name = decoded(safePartName(attr(entry, 'PartName').substring(1)))
        requireThat(!this.overrides.has(name), 'Дублирующийся тип части PPTX')
        this.overrides.set(name, type)
      }
    }
    const embedded = new Set(), printers = new Set(), printerLinks = new Set()
    for (const name of Object.keys(this.parts)) {
      if (name.endsWith('/')) continue
      const type = this.contentType(name)
      requireThat(type || name === '[Content_Types].xml', 'Неизвестный тип части PPTX')
      requireThat(!activePart(name, type), 'Презентация содержит активные компоненты или макросы')
      if (type === PRINTER_TYPE) {
        requireThat(!workbook && PRINTER_PART.test(name) && this.parts[name].length > 0 && this.parts[name].length <= MAX_PRINTER_SETTINGS, 'Недопустимая часть настроек принтера')
        printers.add(name)
        continue
      }
      if (/\.(?:bin|exe|dll|js|vbs|ps1|html|htm|xlsm|docm|pptm|xlsb|zip|pdf|docx|pptx)$/i.test(name)) fail('Презентация содержит неподдерживаемое вложение')
      if (/\.xlsx$/i.test(name)) {
        requireThat(!workbook && /^ppt\/embeddings\//i.test(name), 'Недопустимое вложение в PPTX')
        embedded.add(name)
        continue
      }
      requireThat(!/(?:^|\/)embeddings\//i.test(name), 'Презентация содержит неподдерживаемое вложение')
      if (!/\.(?:xml|rels|svg|vml)$/i.test(name) && !/\+xml$|^application\/xml$/.test(type)) continue
      const doc = this.docs.get(name) || parseXML(this.parts[name], budget)
      inspectXMLSafety(doc.documentElement, workbook)
      if (type === SLIDE_TYPE) {
        const root = doc.documentElement
        requireThat(root.localName === 'sld' && [P, SP].includes(root.namespaceURI) && shapeTree(root), 'Некорректный слайд')
        this.slideParts.add(name)
      }
      if (name.endsWith('.rels')) {
        const owner = ownerOf(name)
        requireThat(!owner || Object.hasOwn(this.parts, owner))
        requireThat(doc.documentElement.namespaceURI === REL && doc.documentElement.localName === 'Relationships')
        const ids = new Set()
        for (const rel of children(doc.documentElement)) {
          requireThat(rel.namespaceURI === REL && rel.localName === 'Relationship')
          const kind = typeName(attr(rel, 'Type')), id = attr(rel, 'Id'), target = attr(rel, 'Target'), mode = attr(rel, 'TargetMode')
          requireThat(id && !ids.has(id) && kind && target)
          ids.add(id)
          requireThat(!/^(?:oleObject|control|activeX|vbaProject|vbaData|webextension|externalLink|attachedTemplate|customUI|macroSheet)$/i.test(kind), 'Презентация содержит активные компоненты')
          if (mode === 'External') {
            requireThat(kind === 'hyperlink', 'Внешние ресурсы в презентации запрещены')
            requireThat(!/^\s*(?:javascript|vbscript|data|shell):/i.test(target), 'Презентация содержит активную ссылку')
            continue
          }
          requireThat(!mode || mode === 'Internal')
          const part = resolveTarget(owner, target, this.parts)
          if (kind === 'printerSettings' || this.contentType(part) === PRINTER_TYPE) {
            requireThat(!workbook && [R + '/printerSettings', SR + '/printerSettings'].includes(attr(rel, 'Type')) && this.contentType(owner) === PRESENTATION_TYPE && this.contentType(part) === PRINTER_TYPE && PRINTER_PART.test(part) && !printerLinks.has(part), 'Недопустимая связь настроек принтера')
            printerLinks.add(part)
          }
          if (kind === 'package') requireThat(!workbook && /^ppt\/charts\//i.test(owner) && /^ppt\/embeddings\/[^/]+\.xlsx$/i.test(part), 'Недопустимое встроенное вложение')
          if (/\.xlsx$/i.test(part)) requireThat(kind === 'package', 'Недопустимое встроенное вложение')
        }
        this.docs.set(name, doc)
      }
    }
    requireThat(printers.size === printerLinks.size && [...printers].every(p => printerLinks.has(p)), 'Настройки принтера не связаны с презентацией')
    for (const name of embedded) new Package(this.parts[name], budget, true)
    if (workbook) {
      const main = this.related('', this.relation('', 'officeDocument'))
      requireThat(this.contentType(main) === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'Недопустимый формат вложенной таблицы')
    }
  }
  doc(name) {
    if (!this.docs.has(name)) {
      requireThat(Object.hasOwn(this.parts, name), 'Отсутствует часть PPTX')
      this.docs.set(name, parseXML(this.parts[name]))
    }
    return this.docs.get(name)
  }
  contentType(name) {
    const extension = name === '_rels/.rels' ? 'rels' : path.extname(name).substring(1).toLowerCase()
    return this.overrides.get(decoded(name)) || this.defaults.get(extension) || ''
  }
  relationships(owner, create = false) {
    const name = relPath(owner)
    if (!Object.hasOwn(this.parts, name) && !this.docs.has(name)) {
      if (!create) return []
      this.docs.set(name, emptyRelations())
      this.dirty.add(name)
    }
    return children(this.doc(name).documentElement, 'Relationship')
  }
  related(owner, relation) {
    requireThat(relation && attr(relation, 'TargetMode') !== 'External')
    return resolveTarget(owner, attr(relation, 'Target'), this.parts)
  }
  relation(owner, type) { return this.relationships(owner).find(r => typeName(attr(r, 'Type')) === type) }
  addRelationship(owner, type, target, namespace = R) {
    const relations = this.relationships(owner, true), doc = this.doc(relPath(owner))
    const ids = new Set(relations.map(r => attr(r, 'Id')))
    let i = 1
    while (ids.has(`rId${i}`)) i++
    const id = `rId${i}`
    const node = doc.createElementNS(REL, 'Relationship')
    node.setAttribute('Id', id)
    node.setAttribute('Type', namespace + '/' + type)
    node.setAttribute('Target', path.relative(path.dirname(owner), target))
    doc.documentElement.appendChild(node)
    this.dirty.add(relPath(owner))
    return id
  }
  setType(name, type) {
    requireThat(type, 'Неизвестный тип части PPTX')
    if (this.contentType(name) === type) return
    const node = this.types.createElementNS(CT, 'Override')
    node.setAttribute('PartName', '/' + name)
    node.setAttribute('ContentType', type)
    this.types.documentElement.appendChild(node)
    this.overrides.set(decoded(name), type)
    this.dirty.add('[Content_Types].xml')
  }
  putPart(name, bytes, type) {
    this.storeBytes(name, bytes)
    this.setType(name, type)
    if (type === SLIDE_TYPE) this.slideParts.add(name)
  }
  storeBytes(name, bytes) {
    const previous = this.parts[name]
    const size = this.partBytes - (previous?.length || 0) + bytes.length
    requireThat(size <= MAX_EXPANDED && bytes.length <= MAX_PART, 'Превышен размер презентации')
    this.parts[name] = bytes
    this.partBytes = size
  }
  serialize(name) {
    return Buffer.from(new XMLSerializer().serializeToString(this.doc(name)).replace(/(<\?xml[^?]*encoding\s*=\s*["'])[^"']*/i, '$1UTF-8'))
  }
  flush() {
    for (const name of this.dirty) this.storeBytes(name, this.serialize(name))
    this.dirty.clear()
  }
  write() {
    this.flush()
    const entries = Object.entries(this.parts)
    requireThat(entries.length <= MAX_ENTRIES && entries.reduce((sum, item) => sum + item[1].length, 0) <= MAX_EXPANDED, 'Превышен размер презентации')
    for (const [, bytes] of entries) requireThat(bytes.length <= MAX_PART, 'Превышен размер части презентации')
    const result = Buffer.from(fflate.zipSync(this.parts, { level: 4 }))
    requireThat(result.length <= MAX_FILE, 'Превышен размер файла PPTX')
    return result
  }
}

function imageData(id, images) {
  requireThat(typeof id === 'string' && id.length <= 256 && object(images) && Object.hasOwn(images, id), 'Изображение не выбрано в студии')
  const value = images[id]
  requireThat(typeof value === 'string' && value.length <= 24 * MiB, 'Слишком большое изображение')
  if (value.startsWith('data:image/webp;')) fail('Для слайда преобразуйте WebP в PNG или JPEG')
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  requireThat(match && match[2].length % 4 === 0, 'Для слайда требуется локальное изображение PNG или JPEG')
  const bytes = Buffer.from(match[2], 'base64')
  requireThat(bytes.length <= 16 * MiB && bytes.toString('base64') === match[2], 'Некорректное изображение')
  const dimensions = imageDimensions(bytes, match[1])
  requireThat(dimensions && dimensions.width > 0 && dimensions.height > 0 && dimensions.width <= 16384 && dimensions.height <= 16384 && dimensions.width * dimensions.height <= 32 * 1024 * 1024, 'Некорректные или слишком большие размеры изображения')
  return { data: value, bytes, format: match[1], ...dimensions }
}
function imageDimensions(bytes, format) {
  if (format === 'png') {
    if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  } else if (format === 'jpeg' && bytes.length > 4 && bytes[0] === 255 && bytes[1] === 216) {
    let at = 2
    while (at + 4 <= bytes.length && bytes[at] === 255) {
      while (bytes[at] === 255) at++
      const marker = bytes[at++]
      if (marker === 0xd9 || marker === 0xda || at + 2 > bytes.length) break
      const length = bytes.readUInt16BE(at)
      if (length < 2 || at + length > bytes.length) break
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) return { width: bytes.readUInt16BE(at + 5), height: bytes.readUInt16BE(at + 3) }
      at += length
    }
  }
  return null
}
function validateSlide(data, images) {
  requireThat(object(data), 'Некорректный слайд')
  const slide = { title: text(data.title, 1000) }
  if (data.body !== undefined) slide.body = text(data.body)
  if (data.bullets !== undefined) slide.bullets = list(data.bullets, 60).map(s => text(s, 1500))
  if (data.image !== undefined) slide.image = imageData(data.image, images)
  if (data.notes !== undefined) slide.notes = text(data.notes)
  if (data.credit !== undefined) slide.credit = text(data.credit, 4000)
  if (data.table !== undefined) {
    slide.table = list(data.table, 30).map(row => list(row, 15).map(s => text(s, 1000)))
    requireThat(slide.table.length && slide.table[0].length && slide.table.every(r => r.length === slide.table[0].length), 'Таблица должна быть прямоугольной')
  }
  if (data.chart !== undefined) {
    const chart = data.chart
    requireThat(object(chart) && ['bar', 'line', 'pie'].includes(chart.type), 'Неизвестный тип диаграммы')
    const labels = list(chart.labels, 60).map(s => text(s, 200))
    const values = list(chart.values, 60).map(v => number(v, -1e15, 1e15))
    requireThat(labels.length && labels.length === values.length && (chart.type !== 'pie' || values.every(v => v >= 0) && values.some(v => v > 0)), 'Некорректные данные диаграммы')
    slide.chart = { type: chart.type, labels, values, title: chart.title === undefined ? '' : text(chart.title, 500) }
  }
  return slide
}
function addGeneratedSlide(pptx, data, theme, width, height) {
  const slide = pptx.addSlide()
  slide.background = { color: 'FFFFFF' }
  const margin = Math.min(width, height) * 0.075, titleH = height * 0.15
  const titleFont = Math.max(12, Math.min(34, 34 * width / 13.333, 1600 / Math.max(data.title.length, 1)))
  slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: width, h: height * 0.025, line: { color: theme, transparency: 100 }, fill: { color: theme } })
  // A short illustrated story gets one coherent copy group and a dominant image.
  // Keep the generic grid for dense or multi-block material.
  const illustrated = width > height && data.image && data.title.length <= 42 &&
    !/[\r\n]/.test(data.title) && data.body?.trim() && data.body.length <= 180 &&
    !/[\r\n]/.test(data.body) && !data.bullets?.length && !data.table && !data.chart
  if (illustrated) {
    const gap = margin * 0.85, availableW = width - 2 * margin - gap
    const copyW = availableW * 0.32, imageW = availableW - copyW
    const imageH = height - 2 * margin, imageX = margin + copyW + gap
    const scale = Math.min(width / 13.333333, height / 7.5)
    let headingSize = 32 * scale, bodySize = 20 * scale
    const lineHeight = (value, size, average) => {
      const capacity = Math.max(1, Math.floor(copyW * 72 / (size * average)))
      let lines = 0, used = 0
      for (const word of value.trim().split(/\s+/)) {
        const length = Array.from(word).length
        if (!used || used + length + 1 > capacity) {
          lines += Math.ceil(length / capacity)
          used = length % capacity || capacity
        } else used += length + 1
      }
      return Math.max(1, lines) * size * 1.38 / 72
    }
    let headingH = lineHeight(data.title, headingSize, .61)
    let bodyH = lineHeight(data.body, bodySize, .55)
    const textGap = margin * .45
    const shrink = Math.min(1, (imageH - textGap) / (headingH + bodyH))
    headingH *= shrink
    bodyH *= shrink
    headingSize *= shrink
    bodySize *= shrink
    const copyY = (height - headingH - bodyH - textGap) / 2
    slide.addText(data.title, {
      x: margin, y: copyY, w: copyW, h: headingH, fontFace: 'Arial',
      fontSize: headingSize, color: theme, bold: true, margin: 0, valign: 'top', fit: 'shrink',
    })
    slide.addText(data.body, {
      x: margin, y: copyY + headingH + textGap, w: copyW, h: bodyH, fontFace: 'Arial',
      fontSize: bodySize, color: '243247', margin: 0, valign: 'top', fit: 'shrink',
    })
    const { width: iw, height: ih } = data.image
    const imageScale = Math.min(imageW / iw, imageH / ih)
    const w = iw * imageScale, h = ih * imageScale
    slide.addImage({
      data: data.image.data, altText: data.credit,
      x: imageX + (imageW - w) / 2, y: (height - h) / 2, w, h,
    })
    if (data.notes) slide.addNotes(data.notes)
    return
  }
  slide.addText(data.title, { x: margin, y: height * 0.055, w: width - 2 * margin, h: titleH, fontFace: 'Arial', fontSize: titleFont, color: theme, bold: true, margin: 0, valign: 'mid', fit: 'shrink' })
  const blocks = []
  if (data.body || data.bullets?.length) blocks.push('text')
  if (data.image) blocks.push('image')
  if (data.table) blocks.push('table')
  if (data.chart) blocks.push('chart')
  const top = height * 0.23, areaH = height - top - margin
  const cols = blocks.length < 2 || width < height ? 1 : 2
  const rows = Math.max(1, Math.ceil(blocks.length / cols)), gap = margin * 0.6
  const boxW = (width - 2 * margin - (cols - 1) * gap) / cols, boxH = (areaH - (rows - 1) * gap) / rows
  for (let i = 0; i < blocks.length; i++) {
    const x = margin + (i % cols) * (boxW + gap), y = top + Math.floor(i / cols) * (boxH + gap)
    const box = { x, y, w: boxW, h: boxH }
    if (blocks[i] === 'text') {
      const lines = [...(data.body ? data.body.split('\n').map(s => ({ text: s, bullet: false })) : []), ...(data.bullets || []).map(s => ({ text: s, bullet: true }))]
      const estimated = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.text.length / Math.max(12, boxW * 10))), 0)
      const size = Math.max(8, Math.min(22, boxH * 72 / Math.max(2, estimated * 1.24)))
      slide.addText(lines.map((line, j) => ({ text: line.text, options: { breakLine: j < lines.length - 1, ...(line.bullet ? { bullet: { indent: size * 0.85 } } : {}) } })), { ...box, fontFace: 'Arial', fontSize: size, color: '243247', margin: 0, valign: 'top', fit: 'shrink' })
    } else if (blocks[i] === 'image') {
      const { width: iw, height: ih } = data.image, scale = Math.min(boxW / iw, boxH / ih)
      const w = iw * scale, h = ih * scale
      slide.addImage({ data: data.image.data, altText: data.credit, x: x + (boxW - w) / 2, y: y + (boxH - h) / 2, w, h })
    } else if (blocks[i] === 'table') {
      const table = data.table.map((row, rowIndex) => row.map(cellText => ({ text: cellText, options: rowIndex ? { color: '243247' } : { fill: { color: theme }, color: 'FFFFFF', bold: true } })))
      const fontSize = Math.max(6, Math.min(15, boxH * 72 / table.length / 1.75, boxW * 72 / table[0].length / 4))
      slide.addTable(table, { ...box, autoPage: false, border: { type: 'solid', pt: 0.5, color: 'DCE3EA' }, color: '243247', fontSize, fontFace: 'Arial', margin: 2, rowH: boxH / table.length, colW: boxW / table[0].length })
    } else if (blocks[i] === 'chart') {
      const chart = data.chart
      slide.addChart(chart.type, [{ name: chart.title || 'Значение', labels: chart.labels, values: chart.values }], { ...box, chartColors: chart.type === 'pie' ? [theme, '93C5FD', 'F3B56A', '64748B', '86EFAC'] : [theme], showTitle: Boolean(chart.title), title: chart.title, titleFontSize: 13, showLegend: chart.type === 'pie', showValue: false, showCatName: false, catAxisLabelFontSize: 10, valAxisLabelFontSize: 10, showCatAxisTitle: false, showValAxisTitle: false })
    }
  }
  if (data.notes) slide.addNotes(data.notes)
}
async function generateValidated(slides, theme, width = 13.333333, height = 7.5) {
  const pptx = new PptxGenJS()
  pptx.defineLayout({ name: 'DEM', width, height })
  pptx.layout = 'DEM'
  pptx.author = 'DEM'
  pptx.subject = 'Презентация DEM'
  let inputBytes = 0
  for (const data of slides) {
    inputBytes += data.image?.bytes.length || 0
    inputBytes += JSON.stringify({ ...data, image: null }).length * 2
    requireThat(inputBytes <= MAX_FILE, 'Презентация содержит слишком много данных')
    addGeneratedSlide(pptx, data, theme, width, height)
  }
  const result = await pptx.write({ outputType: 'nodebuffer', compression: true })
  requireThat(Buffer.isBuffer(result) && result.length <= MAX_FILE, 'Превышен размер файла PPTX')
  return result
}
async function createPresentation(data, images = {}) {
  requireThat(object(data), 'Некорректные параметры презентации')
  const slides = []
  let bytes = 0
  for (const raw of list(data.slides, MAX_SLIDES)) {
    const slide = validateSlide(raw, images)
    bytes += (slide.image?.bytes.length || 0) + JSON.stringify({ ...slide, image: null }).length * 2
    requireThat(bytes <= MAX_FILE, 'Презентация содержит слишком много данных')
    slides.push(slide)
  }
  requireThat(slides.length, 'Нужен хотя бы один слайд')
  const result = await generateValidated(slides, data.theme === undefined ? '2563EB' : hex(data.theme))
  new Package(result)
  return result
}

function openDeck(pkg) {
  const relation = pkg.relation('', 'officeDocument')
  const name = pkg.related('', relation)
  requireThat(pkg.contentType(name) === PRESENTATION_TYPE, 'Требуется обычная презентация PPTX')
  const root = pkg.doc(name).documentElement
  requireThat(root.localName === 'presentation' && [P, SP].includes(root.namespaceURI))
  const list = child(root, 'sldIdLst'), size = child(root, 'sldSz')
  const width = Number(attr(size, 'cx')), height = Number(attr(size, 'cy'))
  requireThat(list && width >= EMU && height >= EMU && width <= 56 * EMU && height <= 56 * EMU, 'Некорректный размер слайдов')
  const deck = { pkg, name, root, list, width, height, p: root.namespaceURI, r: root.namespaceURI === SP ? SR : R }
  deckSlides(deck)
  return deck
}
function deckSlides(deck) {
  const ids = children(deck.list, 'sldId'), rels = deck.pkg.relationships(deck.name)
  requireThat(ids.length && ids.length <= MAX_SLIDES, 'Недопустимое количество слайдов')
  const seen = new Set(), slideIds = new Set()
  return ids.map(node => {
    const relation = rels.find(r => attr(r, 'Id') === relAttr(node, 'id') && typeName(attr(r, 'Type')) === 'slide')
    const name = deck.pkg.related(deck.name, relation)
    requireThat(deck.pkg.slideParts.has(name), 'Некорректная часть слайда')
    requireThat(!seen.has(name) && attr(node, 'id') && !slideIds.has(attr(node, 'id')), 'Дублирующиеся идентификаторы слайдов')
    seen.add(name)
    slideIds.add(attr(node, 'id'))
    return { node, relation, name }
  })
}
function slideRoot(pkg, name) {
  const root = pkg.doc(name).documentElement
  requireThat(root.localName === 'sld' && [P, SP].includes(root.namespaceURI), 'Некорректный слайд')
  return root
}
function shapeTree(root) { return child(child(root, 'cSld'), 'spTree') }
function transformOf(shape) {
  return child(child(shape, 'spPr') || child(shape, 'grpSpPr'), 'xfrm') || child(shape, 'xfrm')
}
function placeholder(shape) { return descendants(children(shape).find(e => /^nv/.test(e.localName)), 'ph')[0] }
function placeholderMatch(tree, ph) {
  if (!ph || !tree) return undefined
  const idx = attr(ph, 'idx'), type = attr(ph, 'type') || 'body'
  const shapes = children(tree).filter(s => placeholder(s))
  if (idx) {
    const found = shapes.find(s => attr(placeholder(s), 'idx') === idx)
    if (found) return found
  }
  return shapes.find(s => (attr(placeholder(s), 'type') || 'body') === type)
}
function relatedRoot(pkg, owner, kind) {
  const r = pkg.relation(owner, kind)
  if (!r) return null
  const name = pkg.related(owner, r)
  return { name, root: pkg.doc(name).documentElement }
}
function slideContext(pkg, name) {
  const layout = relatedRoot(pkg, name, 'slideLayout')
  const master = layout && relatedRoot(pkg, layout.name, 'slideMaster')
  const theme = master && relatedRoot(pkg, master.name, 'theme')
  const scheme = theme && descendants(theme.root, 'clrScheme')[0]
  const colors = Object.create(null)
  for (const c of children(scheme)) {
    const value = attr(children(c)[0], 'lastClr') || attr(children(c)[0], 'val')
    if (/^[0-9A-Fa-f]{6}$/.test(value)) colors[c.localName] = value.toUpperCase()
  }
  const map = child(master?.root, 'clrMap')
  for (const key of ['bg1', 'bg2', 'tx1', 'tx2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']) {
    if (colors[attr(map, key)]) colors[key] = colors[attr(map, key)]
  }
  colors.tx1 ||= colors.dk1 || '243247'
  colors.bg1 ||= colors.lt1 || 'FFFFFF'
  return { layout, master, colors }
}
function numberAttr(node, attribute, fallback = 0) {
  const value = attr(node, attribute)
  const n = Number(value)
  return value && Number.isFinite(n) ? n : fallback
}
function rawGeometry(transform) {
  const off = child(transform, 'off'), ext = child(transform, 'ext')
  if (!off || !ext) return null
  return { x: numberAttr(off, 'x'), y: numberAttr(off, 'y'), w: Math.max(0, numberAttr(ext, 'cx')), h: Math.max(0, numberAttr(ext, 'cy')) }
}
function bounds(shape, context) {
  const direct = rawGeometry(transformOf(shape))
  if (direct) return direct
  const ph = placeholder(shape), layoutShape = placeholderMatch(shapeTree(context.layout?.root), ph)
  return rawGeometry(transformOf(layoutShape)) || rawGeometry(transformOf(placeholderMatch(shapeTree(context.master?.root), placeholder(layoutShape) || ph)))
}
function cropBox(box, deck, map) {
  if (!box) return { x: 0, y: 0, w: 0, h: 0 }
  const clamp = n => Math.max(0, Math.min(1, n))
  const x = clamp((box.x * map.sx + map.x) / deck.width), y = clamp((box.y * map.sy + map.y) / deck.height)
  const right = clamp(((box.x + box.w) * map.sx + map.x) / deck.width), bottom = clamp(((box.y + box.h) * map.sy + map.y) / deck.height)
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) }
}
function groupMap(group, parent) {
  const t = transformOf(group), b = rawGeometry(t)
  const off = child(t, 'chOff'), ext = child(t, 'chExt')
  const cx = numberAttr(ext, 'cx'), cy = numberAttr(ext, 'cy')
  if (!b || !cx || !cy) return parent
  const sx = b.w / cx * parent.sx, sy = b.h / cy * parent.sy
  return { sx, sy, x: parent.x + b.x * parent.sx - numberAttr(off, 'x') * sx, y: parent.y + b.y * parent.sy - numberAttr(off, 'y') * sy }
}
function fillColor(node, colors) {
  const fill = child(node, 'solidFill')
  const color = children(fill)[0]
  if (!color) return undefined
  const value = attr(color, 'val')
  if (color.localName === 'srgbClr' && /^[a-f0-9]{6}$/i.test(value)) return value.toUpperCase()
  if (color.localName === 'schemeClr') return colors[value]
  if (color.localName === 'sysClr' && /^[a-f0-9]{6}$/i.test(attr(color, 'lastClr'))) return attr(color, 'lastClr').toUpperCase()
}
function paragraphText(p) {
  return children(p).map(n => n.localName === 'br' ? '\n' : ['r', 'fld'].includes(n.localName) ? child(n, 't')?.textContent || '' : '').join('')
}
function inheritedProperties(shape, context) {
  const ph = placeholder(shape)
  const layout = placeholderMatch(shapeTree(context.layout?.root), ph)
  const master = placeholderMatch(shapeTree(context.master?.root), placeholder(layout) || ph)
  return [layout, master].filter(Boolean).map(s => {
    const p = child(child(s, 'txBody'), 'p')
    return child(child(p, 'pPr'), 'defRPr') || child(children(p).find(r => r.localName === 'r'), 'rPr')
  })
}
function paragraphStyle(p, shape, context) {
  const props = [child(children(p).find(r => ['r', 'fld'].includes(r.localName)), 'rPr'), child(child(p, 'pPr'), 'defRPr'), child(p, 'endParaRPr'), ...inheritedProperties(shape, context)].filter(Boolean)
  const color = props.map(n => fillColor(n, context.colors)).find(Boolean) || context.colors.tx1
  const size = props.map(n => numberAttr(n, 'sz')).find(n => n > 0) || (/^(title|ctrTitle)$/.test(attr(placeholder(shape), 'type')) ? 3200 : 1800)
  const bold = props.map(n => attr(n, 'b')).find(Boolean)
  return { color, fontSize: Math.min(400, size / 100), bold: bold === '1' || bold === 'true' }
}
function partImage(pkg, name, node, cache) {
  const blip = descendants(node, 'blip')[0], id = relAttr(blip, 'embed')
  const relation = pkg.relationships(name).find(r => attr(r, 'Id') === id && typeName(attr(r, 'Type')) === 'image')
  if (!relation) return undefined
  const part = pkg.related(name, relation)
  if (cache.has(part)) return cache.get(part)
  const bytes = pkg.parts[part], format = path.extname(part).substring(1).toLowerCase().replace(/^jpg$/, 'jpeg')
  let value
  if (['png', 'jpeg'].includes(format)) {
    const size = imageDimensions(bytes, format)
    if (size && size.width && size.height && size.width <= 16384 && size.height <= 16384 && size.width * size.height <= 32 * 1024 * 1024 && bytes.length <= 16 * MiB) value = `data:image/${format};base64,${bytes.toString('base64')}`
  } else if (format === 'gif' && bytes.length >= 13 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) && bytes.readUInt16LE(6) * bytes.readUInt16LE(8) <= 32 * 1024 * 1024 && bytes.length <= 16 * MiB) value = `data:image/gif;base64,${bytes.toString('base64')}`
  cache.set(part, value)
  return value
}
function chartSeries(node) {
  const categories = new Map(descendants(child(node, 'cat') || child(node, 'xVal'), 'pt').map((p, i) => [attr(p, 'idx') || String(i), child(p, 'v')?.textContent || '']))
  const name = descendants(child(node, 'tx'), 'v')[0]?.textContent || child(child(node, 'tx'), 'v')?.textContent || ''
  const points = descendants(child(node, 'val') || child(node, 'yVal'), 'pt').map((p, i) => {
    const raw = child(p, 'v')?.textContent || '', id = attr(p, 'idx') || String(i)
    return { label: categories.get(id) || String(Number(id) + 1), value: Number(raw), raw }
  }).filter(p => p.raw.trim() && Number.isFinite(p.value))
  return { name, points }
}
function renderChart(root, box, deck, colors, emit) {
  if (!box.w || !box.h) return
  const plots = children(descendants(root, 'plotArea')[0]).filter(p => /Chart$/.test(p.localName))
  const series = plots.flatMap(plot => children(plot, 'ser').map(chartSeries)).filter(s => s.points.length)
  const type = plots.length === 1 ? plots[0].localName : ''
  const foreground = colors.tx1 || '243247', accent = colors.accent1 || '2563EB'
  const palette = [accent, 'D97706', '16837B', '9333EA', '64748B', 'DB2777', '4F46E5', '15803D', '9A3412', '0E7490']
  const pt = deck.height / EMU * 72
  function label(value, x, y, w, h, bold = false) {
    emit({ type: 'text', x, y, w, h, text: value, color: foreground, fontSize: Math.min(13, h * pt / 1.4), bold })
  }
  function rect(x, y, w, h, fill) {
    if (w > 0 && h > 0) emit({ type: 'rect', x, y, w, h, fill })
  }
  const titleNode = descendants(root, 'title')[0]
  const title = descendants(titleNode, 't').map(node => node.textContent).join(' ')
  if (title) label(title, box.x, box.y, box.w, box.h * 0.12, true)
  if (!series.length) {
    label('Данные диаграммы недоступны', box.x, box.y + box.h * 0.25, box.w, box.h * 0.15)
    return
  }
  const points = series[0].points
  const simple = series.length === 1 && points.length <= 16 && ['barChart', 'lineChart', 'pieChart', 'doughnutChart'].includes(type)
  const pie = ['pieChart', 'doughnutChart'].includes(type), sum = points.reduce((n, p) => n + p.value, 0)
  if (!simple || pie && (points.length > 10 || !Number.isFinite(sum) || sum <= 0 || points.some(p => p.value < 0))) {
    const total = series.reduce((n, s) => n + s.points.length, 0)
    const rows = []
    for (const s of series) {
      for (const p of s.points.slice(0, 9 - rows.length)) rows.push(`${series.length > 1 && s.name ? s.name + ' · ' : ''}${p.label} — ${p.raw}`)
      if (rows.length >= 9) break
    }
    const start = box.y + box.h * (title ? 0.14 : 0.03), rowH = (box.y + box.h - start) / (rows.length + 2)
    label(`Данные диаграммы (${total})${total > rows.length ? ' · первые ' + rows.length : ''}`, box.x, start, box.w, rowH, true)
    rows.forEach((value, i) => label(value, box.x, start + rowH * (i + 1), box.w, rowH))
    return
  }
  if (pie) {
    const start = box.y + box.h * (title ? 0.17 : 0.08), left = box.x + box.w * 0.02, width = box.w * 0.96
    let x = left
    for (let i = 0; i < points.length; i++) {
      const share = points[i].value / sum, w = width * share
      rect(x, start, w, box.h * 0.15, palette[i])
      x += w
    }
    const rowH = box.h * 0.62 / points.length
    for (let i = 0; i < points.length; i++) {
      const p = points[i], y = start + box.h * 0.2 + i * rowH
      rect(left, y + rowH * 0.2, Math.min(box.w * 0.03, rowH * deck.height / deck.width * 0.6), rowH * 0.55, palette[i])
      label(`${p.label} — ${p.raw} (${Number((p.value / sum * 100).toFixed(1))}%)`, left + box.w * 0.045, y, box.w * 0.91, rowH)
    }
    return
  }
  // Use one zero baseline for positive and negative values. Normalize first to avoid
  // overflow for very large numbers in imported chart caches.
  const magnitude = Math.max(1, ...points.map(p => Math.abs(p.value)))
  const normalized = points.map(p => p.value / magnitude), low = Math.min(0, ...normalized), high = Math.max(0, ...normalized)
  const top = box.y + box.h * (title ? 0.24 : 0.12), bottom = box.y + box.h * 0.8
  const ordinate = value => bottom - (value - low) / (high - low || 1) * (bottom - top)
  const zero = ordinate(0), left = box.x + box.w * 0.025, step = box.w * 0.95 / points.length
  rect(left, zero, box.w * 0.95, Math.max(0.0006, box.h * 0.0025), 'A0A9B4')
  let previous
  for (let i = 0; i < points.length; i++) {
    const point = points[i], x = left + step * i, y = ordinate(normalized[i]), center = x + step * 0.5
    if (type === 'barChart') rect(x + step * 0.18, Math.min(y, zero), step * 0.64, Math.max(Math.abs(zero - y), 0.0008), accent)
    else {
      // Rectangles represent small points along the actual line, allowing the same
      // offline schematic renderer to depict lines without an additional shape type.
      const dotW = Math.min(step * 0.1, box.w * 0.01), dotH = Math.min(box.h * 0.014, dotW * deck.width / deck.height)
      if (previous) for (let j = 1; j < 11; j++) {
        const ratio = j / 11
        rect(previous.x + (center - previous.x) * ratio - dotW / 2, previous.y + (y - previous.y) * ratio - dotH / 2, dotW, dotH, accent)
      }
      rect(center - dotW, y - dotH, dotW * 2, dotH * 2, accent)
      previous = { x: center, y }
    }
    const labelH = box.h * 0.09, labelY = Math.max(box.y + (title ? box.h * 0.12 : 0), Math.min(box.y + box.h * 0.81 - labelH, point.value < 0 ? y + box.h * 0.01 : y - labelH))
    label(point.raw, x, labelY, step, labelH)
    label(point.label, x, box.y + box.h * 0.86, step, box.h * 0.12)
  }
}
class ResultBudget {
  constructor() {
    this.bytes = MAX_RETURN_BYTES
    this.entries = MAX_RETURN_ENTRIES
  }
  add(bytes, entries = 0) {
    this.bytes -= bytes
    this.entries -= entries
    requireThat(this.bytes >= 0 && this.entries >= 0, 'Слишком большой предпросмотр или список объектов. Разделите презентацию на части.')
  }
  text(value) {
    // Six bytes per UTF-16 code unit bounds JSON escaping and UTF-8 output.
    this.add(8 + value.length * 6, 1)
  }
  element(value) {
    // Base64 is already JSON-safe ASCII. Count identical data URLs again for every
    // occurrence instead of relying on string deduplication in V8 or structured clone.
    this.add(768 + (value.text?.length || 0) * 6 + (value.dataUrl?.length || 0), 1)
  }
}
function slideContent(deck, name, cache = new Map(), preview = true, budget = null) {
  const root = slideRoot(deck.pkg, name), context = preview ? slideContext(deck.pkg, name) : null
  const result = { title: '', texts: [], elements: [] }, paragraphs = [], pictures = []
  const initialMap = { x: 0, y: 0, sx: 1, sy: 1 }
  function emit(element) {
    budget?.element(element)
    result.elements.push(element)
  }
  function recordParagraph(p, title) {
    const value = paragraphText(p)
    budget?.text(value)
    paragraphs.push(p)
    result.texts.push(value)
    if (title && value && !result.title) result.title = value
    return value
  }
  function paragraphBox(body, shape, box, title = false) {
    const ps = children(body, 'p')
    if (!ps.length) return
    if (!preview) {
      for (const p of ps) recordParagraph(p, title)
      return
    }
    const bodyPr = child(body, 'bodyPr'), styles = ps.map(p => paragraphStyle(p, shape, context))
    const left = Math.min(box.w / 4, numberAttr(bodyPr, 'lIns', 91440) / deck.width)
    const right = Math.min(box.w / 4, numberAttr(bodyPr, 'rIns', 91440) / deck.width)
    const top = Math.min(box.h / 4, numberAttr(bodyPr, 'tIns', 45720) / deck.height)
    const bottom = Math.min(box.h / 4, numberAttr(bodyPr, 'bIns', 45720) / deck.height)
    const innerW = Math.max(0, box.w - left - right), innerH = Math.max(0, box.h - top - bottom)
    const heights = ps.map((p, i) => {
      const size = styles[i].fontSize * EMU / 72
      const capacity = Math.max(1, innerW * deck.width / (size * 0.53))
      const lines = paragraphText(p).split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(Array.from(line).length / capacity)), 0)
      return size / deck.height * lines * 1.38
    })
    const total = heights.reduce((a, b) => a + b, 0), scale = total > innerH ? innerH / total : 1
    const anchor = attr(bodyPr, 'anchor'), offset = Math.max(0, innerH - total) * (anchor === 'ctr' ? 0.5 : anchor === 'b' ? 1 : 0)
    let y = box.y + top + offset
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i], h = heights[i] * scale, id = paragraphs.length, value = recordParagraph(p, title)
      emit({ type: 'text', x: box.x + left, y, w: innerW, h, text: value, textIndex: id, ...styles[i] })
      y += h
    }
  }
  function tablePreview(table, box, shape) {
    const rows = children(table, 'tr'), grid = children(child(table, 'tblGrid'), 'gridCol')
    if (!preview) {
      for (const row of rows) for (const cell of children(row, 'tc')) paragraphBox(child(cell, 'txBody'), shape, null)
      return
    }
    const widths = grid.map(col => numberAttr(col, 'w')), heights = rows.map(row => numberAttr(row, 'h'))
    const sumW = widths.reduce((a, b) => a + b, 0), sumH = heights.reduce((a, b) => a + b, 0)
    let y = box.y
    for (let ri = 0; ri < rows.length; ri++) {
      const cells = children(rows[ri], 'tc'), h = sumH ? box.h * heights[ri] / sumH : box.h / rows.length
      let x = box.x, col = 0
      for (const cell of cells) {
        const span = Math.max(1, Math.min(grid.length || cells.length, numberAttr(cell, 'gridSpan', 1)))
        const w = sumW ? box.w * widths.slice(col, col + span).reduce((a, b) => a + b, 0) / sumW : box.w / cells.length
        const area = { x, y, w, h }
        emit({ type: 'rect', ...area, fill: fillColor(child(cell, 'tcPr'), context.colors) || (ri % 2 ? 'F1F5F9' : 'FFFFFF') })
        paragraphBox(child(cell, 'txBody'), shape, area)
        x += w
        col += span
      }
      y += h
    }
  }
  function chartPreview(shape, box) {
    const chart = descendants(shape, 'chart')[0], relation = deck.pkg.relationships(name).find(r => attr(r, 'Id') === relAttr(chart, 'id') && typeName(attr(r, 'Type')) === 'chart')
    if (!relation) return
    const root = deck.pkg.doc(deck.pkg.related(name, relation)).documentElement
    renderChart(root, box, deck, context.colors, emit)
  }
  function visit(tree, map) {
    for (const shape of children(tree)) {
      if (shape.localName === 'grpSp') { visit(shape, preview ? groupMap(shape, map) : map); continue }
      const box = preview ? cropBox(bounds(shape, context), deck, map) : null
      if (shape.localName === 'sp' || shape.localName === 'cxnSp') {
        const fill = preview && fillColor(child(shape, 'spPr'), context.colors)
        if (fill && box.w > 0 && box.h > 0) emit({ type: 'rect', ...box, fill })
        paragraphBox(child(shape, 'txBody'), shape, box, /^(title|ctrTitle)$/.test(attr(placeholder(shape), 'type')))
      } else if (shape.localName === 'pic') {
        const id = pictures.length
        pictures.push(shape)
        if (preview) emit({ type: 'image', ...box, imageIndex: id, dataUrl: partImage(deck.pkg, name, shape, cache) })
        else budget?.add(16, 1)
      } else if (shape.localName === 'graphicFrame') {
        const table = descendants(shape, 'tbl')[0]
        if (table) tablePreview(table, box, shape)
        else if (preview) chartPreview(shape, box)
      }
    }
  }
  if (preview) {
    const bg = [root, context.layout?.root, context.master?.root].map(r => fillColor(child(child(child(r, 'cSld'), 'bg'), 'bgPr'), context.colors)).find(Boolean)
    if (bg && bg !== 'FFFFFF') emit({ type: 'rect', x: 0, y: 0, w: 1, h: 1, fill: bg })
  }
  visit(shapeTree(root), initialMap)
  result.title ||= result.texts.find(Boolean) || ''
  if (preview) budget?.text(result.title)
  return { result, paragraphs, pictures }
}
function inspectPresentation(buffer, options) {
  const deck = openDeck(new Package(buffer)), cache = new Map()
  const slides = deckSlides(deck), count = slides.length, budget = new ResultBudget()
  const dimensions = { width: deck.width / EMU, height: deck.height / EMU }
  function readSlide(s, preview) {
    const content = slideContent(deck, s.name, cache, preview, budget)
    deck.pkg.docs.delete(s.name)
    return content
  }
  if (options === undefined) return { ...dimensions, slides: slides.map(s => readSlide(s, true).result) }
  requireThat(object(options), 'Неизвестный режим просмотра презентации')
  if (options.mode === 'inspect') return { ...dimensions, count }
  if (options.mode === 'preview') {
    const slide = slides[index(options.slide, count)]
    return { ...dimensions, count, slide: readSlide(slide, true).result }
  }
  if (options.mode === 'outline') return slides.map((s, slide) => {
    const { result, pictures } = readSlide(s, false)
    return { slide, texts: result.texts, images: pictures.map((_, n) => n) }
  })
  fail('Неизвестный режим просмотра презентации')
}

function addElement(parent, ns, name, attributes = {}, before = null) {
  const node = parent.ownerDocument.createElementNS(ns, name)
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value))
  parent.insertBefore(node, before)
  return node
}
function drawingNS(p) { return p.namespaceURI === SA || p.namespaceURI === SP ? SA : A }
function replaceParagraph(p, value) {
  const ns = drawingNS(p), tokens = children(p).filter(n => n.localName === 'r' || n.localName === 'fld')
  const runs = tokens.map(n => child(n, 't')).filter(Boolean)
  // Preserve the formatting of existing runs, allocating the new string across them.
  for (const br of children(p, 'br')) p.removeChild(br)
  if (!runs.length) {
    const run = addElement(p, ns, 'a:r', {}, child(p, 'endParaRPr') || null)
    runs.push(addElement(run, ns, 'a:t'))
  }
  const letters = Array.from(value)
  let at = 0
  for (let i = 0; i < runs.length; i++) {
    const t = runs[i], size = i === runs.length - 1 ? letters.length - at : Math.min(letters.length - at, Array.from(t.textContent).length)
    const pieces = letters.slice(at, at + size).join('').split(/\r?\n/)
    at += size
    t.textContent = pieces[0]
    if (pieces.length === 1) continue
    let run = t.parentNode
    for (const piece of pieces.slice(1)) {
      const before = run.nextSibling
      addElement(p, ns, 'a:br', {}, before)
      const copy = p.ownerDocument.createElementNS(ns, 'a:r')
      const prop = child(run, 'rPr')
      if (prop) copy.appendChild(prop.cloneNode(true))
      addElement(copy, ns, 'a:t').textContent = piece
      p.insertBefore(copy, before)
      run = copy
    }
  }
}
function styleParagraph(p, op) {
  const ns = drawingNS(p), color = op.color === undefined ? undefined : hex(op.color)
  const fontSize = op.fontSize === undefined ? undefined : Math.round(number(op.fontSize, 1, 400) * 100)
  requireThat(op.bold === undefined || typeof op.bold === 'boolean', 'Некорректный стиль текста')
  requireThat(color !== undefined || fontSize !== undefined || op.bold !== undefined, 'Не задан стиль текста')
  const props = children(p).filter(n => ['r', 'fld', 'br'].includes(n.localName)).map(run => child(run, 'rPr') || addElement(run, ns, 'a:rPr', {}, run.firstChild))
  props.push(child(p, 'endParaRPr') || addElement(p, ns, 'a:endParaRPr'))
  const pPr = child(p, 'pPr')
  if (pPr && child(pPr, 'defRPr')) props.push(child(pPr, 'defRPr'))
  for (const prop of props) {
    if (fontSize !== undefined) prop.setAttribute('sz', String(fontSize))
    if (op.bold !== undefined) prop.setAttribute('b', op.bold ? '1' : '0')
    if (color) {
      for (const node of children(prop).filter(c => /^(?:noFill|solidFill|gradFill|blipFill|pattFill|grpFill)$/.test(c.localName))) prop.removeChild(node)
      const before = children(prop).find(c => c.localName !== 'ln') || null
      const fill = addElement(prop, ns, 'a:solidFill', {}, before)
      addElement(fill, ns, 'a:srgbClr', { val: color })
    }
  }
}
function uniquePart(pkg, original) {
  const names = new Set([...Object.keys(pkg.parts), ...pkg.docs.keys()].map(n => decoded(n).toLowerCase()))
  if (!names.has(decoded(original).toLowerCase())) return original
  const ext = path.extname(original), base = original.slice(0, original.length - ext.length).replace(/\d+$/, '')
  let i = 1
  while (names.has(`${base}${i}${ext}`.toLowerCase())) i++
  return `${base}${i}${ext}`
}
function mediaPart(pkg, data) {
  const name = uniquePart(pkg, `ppt/media/dem-image1.${data.format}`)
  pkg.putPart(name, data.bytes, `image/${data.format}`)
  return name
}
function nextShapeId(root) {
  const ids = new Set(descendants(root, 'cNvPr').map(node => Number(attr(node, 'id'))))
  let id = 1
  while (ids.has(id)) id++
  return id
}
function appendImage(deck, slide, data, op) {
  const root = slideRoot(deck.pkg, slide), tree = shapeTree(root)
  requireThat(tree, 'Не найдена структура слайда')
  const x = number(op.x === undefined ? 0.3 : op.x, 0, 1), y = number(op.y === undefined ? 0.3 : op.y, 0, 1)
  const w = number(op.w === undefined ? Math.min(0.4, 1 - x) : op.w, 0.001, 1), h = number(op.h === undefined ? Math.min(0.4, 1 - y) : op.h, 0.001, 1)
  requireThat(x + w <= 1.000000001 && y + h <= 1.000000001, 'Изображение выходит за пределы слайда')
  const ns = drawingNS(root), id = deck.pkg.addRelationship(slide, 'image', mediaPart(deck.pkg, data), deck.r)
  const extension = child(tree, 'extLst') || null
  const pic = addElement(tree, deck.p, 'p:pic', {}, extension)
  const nv = addElement(pic, deck.p, 'p:nvPicPr')
  addElement(nv, deck.p, 'p:cNvPr', { id: nextShapeId(root), name: 'Изображение DEM',
    ...(op.credit ? { descr:text(op.credit, 4000) } : {}) })
  addElement(nv, deck.p, 'p:cNvPicPr')
  addElement(nv, deck.p, 'p:nvPr')
  const fill = addElement(pic, deck.p, 'p:blipFill'), blip = addElement(fill, ns, 'a:blip')
  blip.setAttributeNS(deck.r, 'r:embed', id)
  addElement(addElement(fill, ns, 'a:stretch'), ns, 'a:fillRect')
  const props = addElement(pic, deck.p, 'p:spPr'), tf = addElement(props, ns, 'a:xfrm')
  addElement(tf, ns, 'a:off', { x: Math.round(x * deck.width), y: Math.round(y * deck.height) })
  addElement(tf, ns, 'a:ext', { cx: Math.round(w * deck.width), cy: Math.round(h * deck.height) })
  addElement(addElement(props, ns, 'a:prstGeom', { prst: 'rect' }), ns, 'a:avLst')
  deck.pkg.dirty.add(slide)
}
function usesRelationship(root, id) {
  for (const node of [root, ...walk(root)]) for (let i = 0; i < node.attributes.length; i++) {
    const a = node.attributes.item(i)
    if ([R, SR].includes(a.namespaceURI) && a.value === id) return true
  }
  return false
}
function replaceImage(deck, slide, picture, data, credit) {
  if (credit) descendants(picture, 'cNvPr')[0]?.setAttribute('descr', text(credit, 4000))
  const blip = descendants(picture, 'blip')[0]
  requireThat(blip, 'Не найдено изображение')
  const imageIds = new Set([picture, ...walk(picture)].flatMap(n => [relAttr(n, 'embed'), relAttr(n, 'link')]).filter(Boolean))
  const previous = deck.pkg.relationships(slide).filter(r => imageIds.has(attr(r, 'Id')) && typeName(attr(r, 'Type')) === 'image')
  const id = deck.pkg.addRelationship(slide, 'image', mediaPart(deck.pkg, data), deck.r)
  blip.removeAttributeNS(deck.r, 'link')
  blip.setAttributeNS(deck.r, 'r:embed', id)
  for (const ext of children(blip, 'extLst')) blip.removeChild(ext)
  deck.pkg.dirty.add(slide)
  const unused = new Set()
  for (const relation of previous) if (!usesRelationship(slideRoot(deck.pkg, slide), attr(relation, 'Id'))) {
    if (attr(relation, 'TargetMode') !== 'External') unused.add(deck.pkg.related(slide, relation))
    relation.parentNode.removeChild(relation)
    deck.pkg.dirty.add(relPath(slide))
  }
  if (unused.size) removeUnused(deck.pkg, unused)
}
function copyGraph(source, dest, old, mapping, reuse, depth = 0) {
  if (mapping.has(old)) return mapping.get(old)
  requireThat(depth <= 64, 'Слишком сложная структура связей PPTX')
  const name = uniquePart(dest, old)
  mapping.set(old, name)
  dest.putPart(name, Buffer.from(source.parts[old]), source.contentType(old))
  const relations = source.relationships(old)
  if (!relations.length) return name
  const doc = parseXML(source.serialize(relPath(old)))
  for (const relation of children(doc.documentElement, 'Relationship')) {
    if (attr(relation, 'TargetMode') === 'External') continue
    const part = source.related(old, relation), kind = typeName(attr(relation, 'Type'))
    const to = mapping.get(part) || reuse(kind, part) || copyGraph(source, dest, part, mapping, reuse, depth + 1)
    relation.setAttribute('Target', path.relative(path.dirname(name), to))
  }
  const newRels = relPath(name)
  dest.docs.set(newRels, doc)
  dest.dirty.add(newRels)
  return name
}
function allocateSlideId(deck) {
  const used = new Set(children(deck.list, 'sldId').map(n => Number(attr(n, 'id'))))
  let id = 256
  while (used.has(id)) id++
  return id
}
function attachSlide(deck, name, to) {
  const id = deck.pkg.addRelationship(deck.name, 'slide', name, deck.r)
  const node = addElement(deck.list, deck.p, 'p:sldId', { id: allocateSlideId(deck) }, children(deck.list, 'sldId')[to] || null)
  node.setAttributeNS(deck.r, 'r:id', id)
  deck.pkg.dirty.add(deck.name)
}
function updateSlideCount(deck) {
  const app = deck.pkg.relation('', 'extended-properties')
  if (!app) return
  const name = deck.pkg.related('', app), root = deck.pkg.doc(name).documentElement, node = child(root, 'Slides')
  if (node) { node.textContent = String(children(deck.list, 'sldId').length); deck.pkg.dirty.add(name) }
}
function duplicateSlide(deck, slide, to) {
  const pkg = deck.pkg
  pkg.flush()
  const preserve = new Set(['slideLayout', 'slideMaster', 'notesMaster', 'theme', 'hyperlink', 'slide'])
  const name = copyGraph(pkg, pkg, slide, new Map(), (kind, part) => preserve.has(kind) ? part : undefined)
  attachSlide(deck, name, to)
}
async function appendSlide(deck, data) {
  requireThat(deck.p === P, 'Добавление новых слайдов в строгом формате PPTX не поддерживается')
  const exemplar = deckSlides(deck)[0].name, template = slideContext(deck.pkg, exemplar)
  const textShapes = descendants(shapeTree(slideRoot(deck.pkg, exemplar)), 'sp').filter(s => children(child(s, 'txBody'), 'p').some(p => paragraphText(p)))
  const titleShape = textShapes.find(s => /^(?:title|ctrTitle)$/.test(attr(placeholder(s), 'type'))) || textShapes[0]
  const titleParagraph = children(child(titleShape, 'txBody'), 'p').find(p => paragraphText(p))
  const theme = titleParagraph ? paragraphStyle(titleParagraph, titleShape, template).color : template.colors.accent1 || '2563EB'
  const generated = new Package(await generateValidated([data], theme, deck.width / EMU, deck.height / EMU))
  const src = openDeck(generated), slide = deckSlides(src)[0].name, pkg = deck.pkg
  const layout = pkg.relation(exemplar, 'slideLayout')
  requireThat(layout, 'В презентации отсутствует шаблон слайда')
  const destLayout = pkg.related(exemplar, layout)
  const notesMaster = pkg.relation(deck.name, 'notesMaster')
  const mapping = new Map()
  const name = copyGraph(generated, pkg, slide, mapping, (kind, part) => {
    if (kind === 'slideLayout') return destLayout
    if (kind === 'notesMaster' && notesMaster) return pkg.related(deck.name, notesMaster)
  })
  const generatedNotesMaster = generated.relation(src.name, 'notesMaster')
  if (!notesMaster && generatedNotesMaster) {
    const from = generated.related(src.name, generatedNotesMaster), target = mapping.get(from)
    if (target) {
      const id = pkg.addRelationship(deck.name, 'notesMaster', target, deck.r)
      const lst = child(deck.root, 'notesMasterIdLst') || addElement(deck.root, deck.p, 'p:notesMasterIdLst', {}, deck.list)
      addElement(lst, deck.p, 'p:notesMasterId').setAttributeNS(deck.r, 'r:id', id)
    }
  }
  attachSlide(deck, name, children(deck.list, 'sldId').length)
}
function allRelationOwners(pkg) {
  return [...new Set([...Object.keys(pkg.parts), ...pkg.docs.keys()])].filter(name => name.endsWith('.rels')).map(ownerOf)
}
function removePart(pkg, name) {
  const rels = relPath(name)
  for (const item of [name, rels]) {
    pkg.partBytes -= pkg.parts[item]?.length || 0
    delete pkg.parts[item]
    pkg.docs.delete(item)
    pkg.dirty.delete(item)
    pkg.overrides.delete(decoded(item))
    pkg.slideParts.delete(item)
  }
  for (const type of children(pkg.types.documentElement, 'Override').filter(n => [decoded(name), decoded(rels)].includes(decoded(attr(n, 'PartName').substring(1))))) {
    pkg.types.documentElement.removeChild(type)
    pkg.dirty.add('[Content_Types].xml')
  }
}
function removeUnused(pkg, candidates) {
  const keep = new Set(), edges = new Map()
  for (const owner of allRelationOwners(pkg)) {
    if (owner && !Object.hasOwn(pkg.parts, owner)) continue
    const targets = pkg.relationships(owner).filter(r => attr(r, 'TargetMode') !== 'External').map(r => pkg.related(owner, r)).filter(p => candidates.has(p))
    if (candidates.has(owner)) edges.set(owner, targets)
    else for (const part of targets) keep.add(part)
  }
  for (const part of keep) for (const target of edges.get(part) || []) keep.add(target)
  for (const part of candidates) if (!keep.has(part)) removePart(pkg, part)
}
function deleteSlide(deck, slide) {
  const pkg = deck.pkg, remaining = deckSlides(deck)
  requireThat(remaining.length > 1, 'Нельзя удалить последний слайд')
  const id = attr(slide.node, 'id'), relationId = attr(slide.relation, 'Id')
  deck.list.removeChild(slide.node)
  slide.relation.parentNode.removeChild(slide.relation)
  for (const node of descendants(deck.root, 'sldId').filter(n => attr(n, 'id') === id)) node.parentNode.removeChild(node)
  for (const node of descendants(deck.root, 'sld').filter(n => relAttr(n, 'id') === relationId)) node.parentNode.removeChild(node)
  pkg.dirty.add(deck.name)
  pkg.dirty.add(relPath(deck.name))
  const candidates = new Set([slide.name])
  const retain = new Set(['slideLayout', 'slideMaster', 'notesMaster', 'theme', 'slide', 'hyperlink'])
  for (const owner of candidates) for (const relation of pkg.relationships(owner)) {
    if (attr(relation, 'TargetMode') !== 'External' && !retain.has(typeName(attr(relation, 'Type')))) candidates.add(pkg.related(owner, relation))
  }
  // Remove links pointing to the deleted slide, but leave the rest of the owner XML intact.
  for (const owner of allRelationOwners(pkg)) {
    if (!owner || candidates.has(owner)) continue
    const links = pkg.relationships(owner).filter(r => attr(r, 'TargetMode') !== 'External' && pkg.related(owner, r) === slide.name)
    for (const rel of links) {
      const rid = attr(rel, 'Id')
      const root = pkg.doc(owner).documentElement
      for (const node of [...walk(root)]) if (relAttr(node, 'id') === rid) {
        if (/^(?:hlinkClick|hlinkHover|sld)$/.test(node.localName)) node.parentNode.removeChild(node)
        else node.removeAttributeNS(node.getAttributeNS(R, 'id') ? R : SR, 'id')
      }
      rel.parentNode.removeChild(rel)
      pkg.dirty.add(relPath(owner))
      pkg.dirty.add(owner)
    }
  }
  removeUnused(pkg, candidates)
}
async function editPresentation(buffer, operations, images = {}) {
  const pkg = new Package(buffer), deck = openDeck(pkg)
  const ops = list(operations, MAX_OPERATIONS)
  for (const op of ops) {
    requireThat(object(op), 'Некорректная операция со слайдом')
    const slides = deckSlides(deck)
    if (op.op === 'add') {
      requireThat(slides.length < MAX_SLIDES, 'Слишком много слайдов')
      await appendSlide(deck, validateSlide(op.slideData, images))
      updateSlideCount(deck)
      continue
    }
    const slide = slides[index(op.slide, slides.length)]
    if (op.op === 'delete') {
      deleteSlide(deck, slide)
      updateSlideCount(deck)
    } else if (op.op === 'move') {
      const to = index(op.to, slides.length)
      deck.list.removeChild(slide.node)
      deck.list.insertBefore(slide.node, children(deck.list, 'sldId')[to] || null)
      pkg.dirty.add(deck.name)
    } else if (op.op === 'duplicate') {
      requireThat(slides.length < MAX_SLIDES, 'Слишком много слайдов')
      const to = op.to === undefined ? op.slide + 1 : index(op.to, slides.length + 1)
      duplicateSlide(deck, slide.name, to)
      updateSlideCount(deck)
    } else if (op.op === 'image') appendImage(deck, slide.name, imageData(op.image, images), op)
    else if (['replace', 'style', 'replaceImage'].includes(op.op)) {
      const content = slideContent(deck, slide.name, new Map(), false)
      if (op.op === 'replaceImage') replaceImage(deck, slide.name, content.pictures[index(op.index, content.pictures.length)], imageData(op.image, images), op.credit)
      else {
        const p = content.paragraphs[index(op.index, content.paragraphs.length)]
        if (op.op === 'replace') replaceParagraph(p, text(op.text))
        else styleParagraph(p, op)
        pkg.dirty.add(slide.name)
      }
    } else fail('Неизвестная операция со слайдом')
    if (Object.keys(pkg.parts).length > MAX_ENTRIES * 1.1) fail('Слишком много частей презентации')
  }
  const result = pkg.write()
  openDeck(new Package(result))
  return result
}
module.exports = { createPresentation, editPresentation, inspectPresentation }

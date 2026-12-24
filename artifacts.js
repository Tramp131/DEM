'use strict'
// A local library of immutable versions. Public identifiers never encode paths.
const fs = require('node:fs')
const io = fs.promises
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const hash = data => createHash('sha256').update(data).digest('hex')
const extension = name => path.extname(name).slice(1).toLowerCase()
const safeName = name => path.basename(name).replace(/[\\/:?*"<>|\p{Cc}\p{Cf}]/gu, '_')
const stat = file => io.lstat(file).catch(e => {
  if (e.code !== 'ENOENT') throw e
  return null
})
function checkFile(s) {
  if (!s?.isFile() || s.nlink !== 1) throw Error('Выберите обычный файл без ссылок')
}
async function checkDirectory(dir) {
  const s = await stat(dir)
  if (!s?.isDirectory() || s.isSymbolicLink()) throw Error('Небезопасный каталог студии')
}
function same(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && b.nlink === 1
}
async function readLocal(file, limit) {
  const entry = await stat(file)
  checkFile(entry)
  if (!entry.size || entry.size > limit)
    throw Error('Файл пуст или превышает ограничение размера')
  const h = await io.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    if (!same(entry, await h.stat())) throw Error('Файл изменился')
    const data = Buffer.alloc(entry.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await h.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw Error('Файл изменился при чтении')
      offset += bytesRead
    }
    if (!same(entry, await h.stat())) throw Error('Файл изменился при чтении')
    return data
  } finally { await h.close() }
}
async function writeNew(file, data) {
  const h = await io.open(file, 'wx', 0o600)
  try {
    await h.writeFile(data)
    await h.sync()
  } finally { await h.close() }
}
async function exportCopy(file, data, ext, confirmReplace) {
  const valid = ext === 'jpeg' ? ['jpg', 'jpeg'] : [ext]
  if (!valid.includes(extension(file)) || !Buffer.isBuffer(data) || !data.length)
    throw Error('Укажите файл с расширением .' + ext)
  const original = await stat(file)
  if (original) {
    checkFile(original)
    await io.access(file, fs.constants.W_OK)
    if (!await confirmReplace?.(file)) return false
  }
  const temp = await io.mkdtemp(path.join(path.dirname(file), '.dem-export-'))
  const staged = path.join(temp, 'content')
  try {
    await writeNew(staged, data)
    if (!original) {
      // Atomic creation without clobbering a file created while the dialog was open.
      await io.link(staged, file)
    } else {
      if (!same(original, await stat(file))) throw Error('Файл уже изменился')
      const backup = file + '.dem-' + randomUUID() + '.bak'
      await io.copyFile(file, backup, fs.constants.COPYFILE_EXCL)
      if (!same(original, await stat(file))) throw Error('Файл уже изменился')
      await io.rename(staged, file)
    }
    return true
  } finally { await io.rm(temp, { recursive: true, force: true }) }
}

function createLibrary(profile, formats, { maxStorage = 512 * 1024 * 1024 } = {}) {
  const root = path.join(profile, 'studio')
  let queue = Promise.resolve()
  const records = new Map()
  let initialized = false
  const serial = fn => {
    const next = queue.then(async () => { await init(); return fn() })
    queue = next.catch(() => {})
    return next
  }
  function format(name) {
    const kind = Object.keys(formats).find(k => formats[k].extensions.includes(extension(name)))
    if (!kind) throw Error('Формат файла не поддерживается')
    return kind
  }
  async function init() {
    await io.mkdir(root, { mode: 0o700, recursive: true })
    await checkDirectory(root)
    if (initialized) return
    for (const id of await io.readdir(root)) {
      if (!uuid.test(id)) continue
      const dir = path.join(root, id)
      try {
        await checkDirectory(dir)
        const info = JSON.parse(await readLocal(path.join(dir, 'info.json'), 8192))
        if (info.id !== id || typeof info.name !== 'string' || safeName(info.name) !== info.name ||
            format(info.name) !== info.kind || (info.parentId && !uuid.test(info.parentId)) ||
            !Number.isSafeInteger(info.size) || info.size < 1 ||
            info.size > formats[info.kind].maxBytes || !/^[a-f0-9]{64}$/.test(info.digest)) continue
        records.set(id, info)
      } catch { /* An incomplete or damaged item must not hide other documents. */ }
    }
    initialized = true
  }
  function describe({ id, name, kind, mime, width, height, count, size, created, parentId }) {
    return { id, name, kind, mime, width, height, size, created,
      ...(count ? { count } : {}), ...(parentId ? { parentId } : {}) }
  }
  function record(id) {
    if (!records.has(id)) throw Error('Документ не найден в студии. Откройте его заново.')
    return records.get(id)
  }
  // Source details are local metadata. Only explicit reads include them.
  function validCredit(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 4000 &&
      Buffer.byteLength(value) <= 5200 && !/[\p{Cc}]/u.test(value)
  }
  function put(name, data, parentId, signal, credit) {
    return serial(async () => {
      if (typeof name !== 'string' || name.length > 255) throw Error('Проверьте имя файла')
      name = safeName(name)
      const kind = format(name)
      if (parentId) record(parentId)
      if (!Buffer.isBuffer(data) || !data.length || data.length > formats[kind].maxBytes)
        throw Error('Файл пуст или превышает ограничение размера')
      let used = data.length
      for (const r of records.values()) used += r.size
      if (used > maxStorage || records.size >= 500)
        throw Error('Исчерпан лимит студии. Сохраните нужные копии и удалите старые версии.')
      const details = await formats[kind].inspect(data, name, signal)
      signal?.throwIfAborted()
      const id = randomUUID()
      const info = { id, kind, name, size: data.length, created: Date.now(),
        ...details, digest: hash(data), ...(parentId ? { parentId } : {}) }
      if (kind === 'image' && validCredit(credit)) info.credit = credit
      const temp = await io.mkdtemp(path.join(root, '.import-'))
      try {
        await writeNew(path.join(temp, 'content'), data)
        await writeNew(path.join(temp, 'info.json'), JSON.stringify(info))
        signal?.throwIfAborted()
        await io.rename(temp, path.join(root, id))
      } catch (e) {
        await io.rm(temp, { recursive: true, force: true })
        throw e
      }
      records.set(id, info)
      return describe(info)
    })
  }
  return {
    put,
    async importFile(file, signal) {
      const name = path.basename(file)
      const data = await readLocal(file, formats[format(name)].maxBytes)
      return put(name, data, undefined, signal)
    },
    describe: id => serial(() => describe(record(id))),
    list: () => serial(() => [...records.values()].sort((a,b) => b.created - a.created).map(describe)),
    get: id => serial(async () => {
      const info = record(id)
      const dir = path.join(root, id)
      await checkDirectory(dir)
      const data = await readLocal(path.join(dir, 'content'), info.size)
      if (data.length !== info.size || hash(data) !== info.digest)
        throw Error('Локальная копия изменилась. Откройте оригинал заново.')
      return { item: describe(info), data, ...(validCredit(info.credit) ? {credit:info.credit} : {}) }
    }),
    forget: id => serial(async () => {
      record(id)
      const dir = path.join(root, id)
      await checkDirectory(dir)
      await io.rm(dir, { recursive: true })
      records.delete(id)
      return true
    }),
  }
}
module.exports = { createLibrary, exportCopy, readLocal, extension }

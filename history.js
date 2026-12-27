'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const io = fs.promises
const revisionKey = '__dem_history_checkpoint'
const recordName = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/i
const temporaryName = /^\.history-[0-9a-f-]{36}\.tmp$/i
const clone = (value) => JSON.parse(JSON.stringify(value))
const metadata = (value) => ({
  ...value,
  chats: value.chats.map(({ messages, ...chat }) => chat),
})
function validate(value, complete = false) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.chats) ||
    Object.hasOwn(value, revisionKey))
    throw Error('Неверный формат истории')
  const ids = new Set()
  for (const chat of value.chats) {
    if (!chat || typeof chat.id !== 'string' || !chat.id || ids.has(chat.id) ||
      ((complete || Object.hasOwn(chat, 'messages')) && !Array.isArray(chat.messages)))
      throw Error('Неверный формат чата')
    ids.add(chat.id)
  }
}
async function readJSON(file) {
  let handle
  try {
    const entry = await io.lstat(file)
    if (!entry.isFile() || entry.nlink !== 1) throw Error('Недопустимый файл истории')
    handle = await io.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Недопустимый файл истории')
    return JSON.parse(await handle.readFile('utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally {
    await handle?.close()
  }
}
async function atomicJSON(file, value) {
  const temporary = path.join(path.dirname(file), '.history-' + randomUUID() + '.tmp')
  let handle
  let created = false
  let installed = false
  try {
    handle = await io.open(temporary, 'wx', 0o600)
    created = true
    await handle.writeFile(JSON.stringify(value), 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    const old = await io.lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (old && (!old.isFile() || old.nlink !== 1))
      throw Error('Недопустимый файл истории')
    await io.rename(temporary, file)
    installed = true
  } finally {
    await handle?.close()
    if (created && !installed) await io.rm(temporary, { force: true })
  }
}
function createHistory(dir) {
  const checkpointFile = path.join(dir, 'history.json')
  const indexFile = path.join(dir, 'history-index.json')
  const dataDir = path.join(dir, 'history-data')
  let queue = Promise.resolve()
  let loaded = false
  let current = null
  let baseRevision = null
  let refs = new Map()
  let dirty = false
  let fullCleanupPending = false
  const pendingDeletes = new Set()
  const warnings = []
  // Повреждённый файл не удаляется: копия остаётся рядом для восстановления.
  async function readOrDamaged(file) {
    try {
      return { value: await readJSON(file) }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return { damaged: true, value: null }
    }
  }
  const aside = (file) => io.rename(file, file + '.damaged-' + Date.now())
  const placeholder = () => [{
    role: 'assistant',
    localOnly: true,
    text: 'Сообщения этого чата не прочитаны: файл повреждён. Копия сохранена в профиле DEM.',
  }]
  function enqueue(task) {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }
  async function dataDirectory(create = false) {
    if (create) await io.mkdir(dataDir, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
    const stat = await io.lstat(dataDir).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw Error('Недопустимая папка истории')
    if (stat && create) await io.chmod(dataDir, 0o700)
    return !!stat
  }
  async function fullCleanup() {
    if (!dirty) await io.rm(indexFile, { force: true })
    if (await dataDirectory()) {
      const keep = new Set(refs.values())
      for (const name of await io.readdir(dataDir)) {
        if ((recordName.test(name) && !keep.has(name)) || temporaryName.test(name))
          await io.rm(path.join(dataDir, name), { force: true })
      }
    }
    for (const name of await io.readdir(dir)) {
      if (temporaryName.test(name)) await io.rm(path.join(dir, name), { force: true })
    }
    pendingDeletes.clear()
    fullCleanupPending = false
  }
  async function cleanupChanged() {
    if (fullCleanupPending) return fullCleanup()
    if (!pendingDeletes.size) return
    await dataDirectory()
    for (const name of pendingDeletes) {
      await io.rm(path.join(dataDir, name), { force: true })
      pendingDeletes.delete(name)
    }
  }
  async function initialize() {
    if (loaded) return cleanupChanged()
    const main = await readOrDamaged(checkpointFile)
    const checkpoint = main.value
    const revision = checkpoint?.[revisionKey] ?? null
    let value = checkpoint
    if (checkpoint) {
      value = { ...checkpoint }
      delete value[revisionKey]
      validate(value, true)
    }
    const journal = await readOrDamaged(indexFile)
    const index = journal.value
    if (journal.damaged) {
      // Записи, на которые ссылался индекс, нельзя отдавать очистке.
      if (await dataDirectory()) await aside(dataDir)
      await aside(indexFile)
      warnings.push('Журнал истории повреждён. Открыта последняя полная копия.')
    }
    if (main.damaged) {
      await aside(checkpointFile)
      warnings.push('Основной файл истории повреждён. Восстановлено то, что удалось прочитать.')
    }
    if (index && (index.version !== 1 || !Array.isArray(index.refs) ||
      !Object.hasOwn(index, 'baseRevision') ||
      (index.baseRevision !== null && typeof index.baseRevision !== 'string')))
      throw Error('Неверный индекс истории')
    const recovered = new Map()
    let pending = false
    if (index && (main.damaged || index.baseRevision === revision)) {
      validate(index.state)
      const ids = new Set(index.state.chats.map((chat) => chat.id))
      for (const entry of index.refs) {
        if (!entry || !ids.has(entry.id) || recovered.has(entry.id) ||
          typeof entry.file !== 'string' || !recordName.test(entry.file))
          throw Error('Неверная ссылка истории')
        recovered.set(entry.id, entry.file)
      }
      if (recovered.size && !(await dataDirectory())) throw Error('Нет сообщений истории')
      const base = new Map((value?.chats || []).map((chat) => [chat.id, chat]))
      const chats = []
      for (const chat of index.state.chats) {
        let messages = base.get(chat.id)?.messages
        if (recovered.has(chat.id)) {
          const file = path.join(dataDir, recovered.get(chat.id))
          const record = await readOrDamaged(file)
          if (Array.isArray(record.value)) messages = record.value
          else {
            if (record.damaged) await aside(file)
            recovered.delete(chat.id)
            warnings.push('Часть сообщений чата «' + (chat.title || chat.id) + '» не прочитана.')
            messages = Array.isArray(messages) ? messages : placeholder()
          }
        }
        if (!Array.isArray(messages)) {
          if (!main.damaged) throw Error('Нет сообщений чата')
          messages = placeholder()
        }
        chats.push({ ...chat, messages })
      }
      value = { ...index.state, chats }
      pending = true
    }
    current = value
    baseRevision = revision
    refs = recovered
    dirty = pending
    loaded = true
    // После восстановления сразу записываем целую контрольную точку.
    if (current && warnings.length) return writeCheckpoint(current)
    // A checkpoint revision makes an obsolete pre-checkpoint index harmless,
    // including after a crash between replacing history.json and removing it.
    if (checkpoint || index) {
      fullCleanupPending = true
      await fullCleanup()
    }
  }
  async function writeCheckpoint(value) {
    const revision = randomUUID()
    await atomicJSON(checkpointFile, { ...value, [revisionKey]: revision })
    current = value
    baseRevision = revision
    refs = new Map()
    dirty = false
    fullCleanupPending = true
    await fullCleanup()
  }
  return {
    takeWarning() {
      return warnings.splice(0).join(' ')
    },
    load() {
      return enqueue(async () => {
        await initialize()
        return current === null ? null : clone(current)
      })
    },
    async save(value) {
      // Capture immediately: queued work must not observe later UI mutations.
      const snapshot = clone(value)
      validate(snapshot)
      return enqueue(async () => {
        await initialize()
        const previous = new Map((current?.chats || []).map((chat) => [chat.id, chat]))
        let messagesChanged = false
        const changed = []
        const chats = snapshot.chats.map((chat) => {
          const old = previous.get(chat.id)
          if (!Object.hasOwn(chat, 'messages')) {
            if (!old) throw Error('Для нового чата нужны сообщения')
            return { ...chat, messages: old.messages }
          }
          if (!old || !isDeepStrictEqual(old.messages, chat.messages)) {
            changed.push(chat)
            messagesChanged = true
          }
          return chat
        })
        const next = { ...snapshot, chats }
        const nextIds = new Set(chats.map((chat) => chat.id))
        const deleted = [...previous.keys()].some((id) => !nextIds.has(id))
        if (!messagesChanged && current && JSON.stringify(metadata(current)) === JSON.stringify(metadata(next))) {
          return
        }
        await io.mkdir(dir, { recursive: true, mode: 0o700 })
        if (deleted) {
          // Remove deleted content from both the old checkpoint and message
          // records before acknowledging deletion, rather than retaining a tombstone.
          await writeCheckpoint(next)
          return
        }
        const nextRefs = new Map(refs)
        const created = []
        try {
          if (changed.length) await dataDirectory(true)
          for (const chat of changed) {
            const name = randomUUID() + '.json'
            await atomicJSON(path.join(dataDir, name), chat.messages)
            created.push(name)
            nextRefs.set(chat.id, name)
          }
          await atomicJSON(indexFile, {
            version: 1,
            baseRevision,
            state: metadata(next),
            refs: [...nextRefs].map(([id, file]) => ({ id, file })),
          })
        } catch (error) {
          for (const name of created) pendingDeletes.add(name)
          await cleanupChanged().catch(() => {})
          throw error
        }
        const keep = new Set(nextRefs.values())
        for (const name of refs.values()) {
          if (!keep.has(name)) pendingDeletes.add(name)
        }
        current = next
        refs = nextRefs
        dirty = true
        await cleanupChanged()
      })
    },
    flush() {
      return enqueue(async () => {
        await initialize()
        if (dirty) await writeCheckpoint(current)
      })
    },
  }
}
module.exports = { createHistory }

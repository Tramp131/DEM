'use strict'
const fs = require('node:fs'),
  path = require('node:path')
const { randomUUID } = require('node:crypto')
const max = 192 * 1024
const blocked =
  /^(\.|node_modules$|__pycache__$|target$|dist$|credentials(?:\.|$)|id_(rsa|ed25519))|\.(pem|key|bak|pfx|p12|exe|dll|lnk|sys|com|scr|reg|url|msi|hta|cmd|bat|vbs)$/i
function resolve(root, rel, create = false) {
  if (!root || typeof rel !== 'string') throw Error('Нужна рабочая папка')
  if (rel === '' || rel === '.') return root
  const parts = rel.split(/[\\/]/)
  let full = root
  for (const [i, name] of parts.entries()) {
    if (
      !name ||
      blocked.test(name) ||
      /[\x00-\x1f<>:"|?*]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(
        name,
      )
    )
      throw Error('Недопустимый путь')
    full = path.join(full, name)
    const stat = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!stat && create && i === parts.length - 1) break
    if (
      !stat ||
      stat.isSymbolicLink() ||
      (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))
    )
      throw Error('Нет файла или путь содержит ссылку')
    if (path.relative(root, fs.realpathSync(full)).startsWith('..'))
      throw Error('Выход за границы папки')
  }
  return full
}
async function listPage(root, rel, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error('Нужен целый неотрицательный offset')
  const entries = await fs.promises.readdir(resolve(root, rel), {
    withFileTypes: true,
  })
  const sorted = entries
    .filter((x) => !blocked.test(x.name) && (x.isFile() || x.isDirectory()))
    .sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
    )
  const items = sorted.slice(offset, offset + 400).map((x) => ({
    dir: x.isDirectory(),
    name: x.name,
    path: rel && rel !== '.' ? rel + '/' + x.name : x.name,
  }))
  return {
    items,
    nextOffset: offset + items.length < sorted.length ? offset + items.length : null,
  }
}
function read(file) {
  const st = fs.statSync(file)
  if (!st.isFile() || st.size > max)
    throw Error('Выберите текстовый файл до 192 КБ')
  const s = fs.readFileSync(file, 'utf8')
  if (s.includes('\0') || s.includes('\ufffd'))
    throw Error('Поддерживается текст в UTF-8')
  return s
}
const tools = [
  ['list_files', 'List files in a project directory. Use "." for root.'],
  ['read_file', 'Read one UTF-8 file.'],
  [
    'write_file',
    'Propose a new UTF-8 file or a complete replacement. Read existing file first. Parent directory must exist.',
  ],
].map(([name, description]) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path from project root',
        },
        ...(name === 'list_files'
          ? {
              offset: {
                type: 'integer',
                minimum: 0,
                description: 'Continue a previous listing using its next offset. Default 0.',
              },
            }
          : {}),
        ...(name === 'write_file'
          ? { content: { type: 'string', description: 'Complete file text' } }
          : {}),
      },
      required: name === 'write_file' ? ['path', 'content'] : ['path'],
    },
  },
}))
async function execute(root, call, seen, approve) {
  const { name, arguments: args } = call.function
  if (!tools.some((t) => t.function.name === name))
    throw Error('Неизвестный инструмент')
  const { path: rel, content, offset } =
    typeof args === 'string' ? JSON.parse(args) : args
  if (name === 'list_files') {
    const page = await listPage(root, rel, offset)
    const text = page.items
      .map((x) => x.path + (x.dir ? '/' : ''))
      .join('\n')
    return text + (page.nextOffset === null ? '' :
      '\n[Список продолжается. Вызови list_files с тем же path и offset: ' + page.nextOffset + ']')
  }
  const file = resolve(root, rel, name === 'write_file')
  if (name === 'read_file') {
    const value = read(file)
    seen.set(file, value)
    return value
  }
  if (
    typeof content !== 'string' ||
    Buffer.byteLength(content) > max ||
    content.includes('\0')
  )
    throw Error('Нужен текст до 192 КБ')
  const exists = fs.existsSync(file)
  const original = exists ? fs.lstatSync(file) : null
  if (exists && (!seen.has(file) || read(file) !== seen.get(file)))
    throw Error('Сначала прочитай актуальный файл')
  if (
    !(await approve({ file, content, before: exists ? seen.get(file) : null }))
  )
    return 'Запись отклонена пользователем'
  const validate = () => {
    if (resolve(root, rel, true) !== file) throw Error('Путь изменён')
    const current = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!exists) {
      if (current) throw Error('Файл уже появился')
    } else if (
      !current || current.dev !== original.dev || current.ino !== original.ino ||
      current.mode !== original.mode || current.uid !== original.uid || current.gid !== original.gid ||
      current.nlink !== 1 || read(file) !== seen.get(file)
    )
      throw Error('Файл изменился')
    // Rename permission on the parent must not bypass the original file's ACL/mode.
    if (exists) fs.accessSync(file, fs.constants.W_OK)
  }
  validate()
  const temporary = path.join(path.dirname(file), '.dem-' + randomUUID() + '.tmp')
  let fd,
    created = false
  try {
    fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    )
    created = true
    fs.writeFileSync(fd, content, 'utf8')
    if (original) {
      if (process.platform !== 'win32') {
        const prepared = fs.fstatSync(fd)
        if (prepared.uid !== original.uid || prepared.gid !== original.gid)
          fs.fchownSync(fd, original.uid, original.gid)
      }
      fs.fchmodSync(fd, original.mode & 0o777)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    validate()
    if (exists) {
      fs.copyFileSync(
        file,
        file + '.dem-' + randomUUID() + '.bak',
        fs.constants.COPYFILE_EXCL,
      )
      validate()
      fs.renameSync(temporary, file)
    } else {
      // Linking installs the prepared file atomically without replacing a file
      // created by another process after validation.
      fs.linkSync(temporary, file)
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    if (created) fs.rmSync(temporary, { force: true })
  }
  seen.set(file, content)
  return 'Сохранено: ' + rel
}
module.exports = { tools, resolve, listPage, read, execute }

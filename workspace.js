'use strict'
const fs = require('node:fs'),
  path = require('node:path')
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
function list(root, rel) {
  return fs
    .readdirSync(resolve(root, rel), { withFileTypes: true })
    .filter((x) => !blocked.test(x.name) && (x.isFile() || x.isDirectory()))
    .map((x) => ({
      dir: x.isDirectory(),
      name: x.name,
      path: rel && rel !== '.' ? rel + '/' + x.name : x.name,
    }))
    .sort(
      (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name),
    )
    .slice(0, 400)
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
  const { path: rel, content } =
    typeof args === 'string' ? JSON.parse(args) : args
  const file = resolve(root, rel, name === 'write_file')
  if (name === 'list_files')
    return list(root, rel)
      .map((x) => x.path + (x.dir ? '/' : ''))
      .join('\n')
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
  if (exists && (!seen.has(file) || read(file) !== seen.get(file)))
    throw Error('Сначала прочитай актуальный файл')
  if (
    !(await approve({ file, content, before: exists ? seen.get(file) : null }))
  )
    return 'Запись отклонена пользователем'
  if (resolve(root, rel, true) !== file) throw Error('Путь изменён')
  if (exists) {
    if (read(file) !== seen.get(file)) throw Error('Файл изменился')
    fs.copyFileSync(
      file,
      file + '.dem-' + Date.now() + '.bak',
      fs.constants.COPYFILE_EXCL,
    )
  }
  fs.writeFileSync(file, content, { flag: exists ? 'w' : 'wx' })
  seen.set(file, content)
  return 'Сохранено: ' + rel
}
module.exports = { tools, resolve, list, read, execute }

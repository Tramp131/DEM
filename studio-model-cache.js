'use strict'
const path = require('node:path')
const fs = require('node:fs/promises')
const { createHash } = require('node:crypto')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')

// Assets come solely from the pinned manifest in studio-flux, never from IPC.
async function safeStat(file) {
  const stat = await fs.lstat(file,{bigint:true}).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n) throw Error('Небезопасный файл в каталоге моделей DEM.')
  return stat
}

// Avoid reading several GB for every edit in the same session. Never persist trust
// across restarts or reuse it for a replaced file. The executable is hashed at unpack.
async function verified(file, asset, signal, checked) {
  const stat = await safeStat(file)
  if (!stat || Number(stat.size) !== asset.size) return false
  const stamp = [asset.sha256,stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/')
  if (checked?.get(file) === stamp) return true
  const hash = createHash('sha256')
  const handle = await fs.open(file, 'r')
  try {
    for await (const chunk of handle.createReadStream({signal, highWaterMark:1024 * 1024})) hash.update(chunk)
    if (hash.digest('hex') !== asset.sha256) return false
    checked?.set(file, stamp)
    return true
  } finally { await handle.close() }
}

async function download(asset, target, request, signal, report) {
  const part = target + '.part'
  let offset = Number((await safeStat(part))?.size ?? 0)
  if (offset >= asset.size) {
    if (await verified(part,asset,signal)) return fs.rename(part,target)
    await fs.unlink(part)
    offset = 0
  }
  const headers = offset ? { Range:'bytes=' + offset + '-' } : {}
  const response = await request(asset.url,{signal,headers})
  if (response.status === 200) offset = 0
  const expected = 'bytes ' + offset + '-' + (asset.size - 1) + '/' + asset.size
  if (!response.body || (response.url && !response.url.startsWith('https://')) ||
      !(response.status === 200 || (response.status === 206 && response.headers.get('content-range') === expected)) ||
      (response.headers.has('content-length') && Number(response.headers.get('content-length')) !== asset.size - offset)) {
    await response.body?.cancel()
    throw Error('Сервер не вернул файл модели целиком. Повторите загрузку. HTTP ' + response.status)
  }
  let received = offset
  const limit = new Transform({
    transform(chunk, _, next) {
      received += chunk.length
      if (received > asset.size) return next(Error('Превышен размер файла модели.'))
      report(received)
      next(null,chunk)
    },
  })
  // Keep the partial file after an interruption. Only a verified file becomes active.
  const handle = await fs.open(part, offset ? 'a' : 'w', 0o600)
  try {
    await pipeline(Readable.fromWeb(response.body), limit, handle.createWriteStream(), {signal})
  } finally { await handle.close() }
  if (received !== asset.size) throw Error('Загрузка прервалась. Повторите запрос для продолжения.')
  if (!await verified(part,asset,signal)) {
    await fs.unlink(part)
    throw Error('Контрольная сумма файла модели не совпала. Повторите загрузку.')
  }
  signal.throwIfAborted()
  await fs.rename(part,target)
}

async function ensureAssets({dir, assets, confirm, progress, signal, checked, request = fetch}) {
  signal.throwIfAborted()
  await fs.mkdir(dir, {recursive:true, mode:0o700})
  if (!(await fs.lstat(dir)).isDirectory()) throw Error('Проверьте каталог моделей DEM.')
  progress('Проверяю файлы FLUX.2 klein…')
  const missing = []
  for (const asset of assets) {
    signal.throwIfAborted()
    if (!await verified(path.join(dir,asset.name),asset,signal,checked)) missing.push(asset)
  }
  if (!missing.length) return
  const total = missing.reduce((bytes,a) => bytes + a.size,0)
  signal.throwIfAborted()
  if (!await confirm(total)) throw Error('Загрузка FLUX.2 klein отменена.')
  let done = 0, last = -1
  function report(bytes) {
    const percent = Math.floor((done + bytes) * 100 / total)
    if (percent === last) return
    last = percent
    progress('Загрузка FLUX.2 klein — ' + percent + ' %. После загрузки проверю файлы.')
  }
  for (const a of missing) {
    signal.throwIfAborted()
    report(0)
    await download(a,path.join(dir,a.name),request,signal,report)
    done += a.size
  }
}

module.exports = { ensureAssets }

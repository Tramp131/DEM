'use strict'

// Image bytes and API responses are untrusted. No response URL is ever fetched.
const MAX_BYTES = 16 * 1024 * 1024
const MAX_RESPONSE = 24 * 1024 * 1024
const MAX_SIDE = 16384
const MAX_PIXELS = 32000000
function dimensions(mime, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS)
    throw Error('Размер изображения превышает лимит: 32 Мп, 16384 на сторону')
  return { mime, width, height }
}
// Read only the bounded first TIFF IFD; Chromium applies the EXIF transform.
function exifOrientation(bytes) {
  if (bytes.length < 20 || bytes.toString('hex', 0, 6) !== '457869660000') return 1
  const tiff = bytes.subarray(6), order = tiff.toString('ascii', 0, 2)
  if (order !== 'II' && order !== 'MM') return 1
  const u16 = at => order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)
  const u32 = at => order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at)
  if (u16(2) !== 42) return 1
  const at = u32(4)
  if (at < 8 || at > tiff.length - 2) return 1
  const count = u16(at)
  if (count > 512 || count * 12 > tiff.length - at - 2) return 1
  for (let i = 0; i < count; i++) {
    const entry = at + 2 + i * 12
    if (u16(entry) === 274 && u16(entry + 2) === 3 && u32(entry + 4) === 1) {
      const value = u16(entry + 8)
      return value >= 1 && value <= 8 ? value : 1
    }
  }
  return 1
}
function imageInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_BYTES)
    throw Error('Нужно изображение размером до 16 МиБ')
  const b = buffer
  if (b.length >= 33 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    if (b.readUInt32BE(8) !== 13 || b.toString('ascii', 12, 16) !== 'IHDR') throw Error('Повреждён PNG')
    let offset = 8, end = false, data = false
    while (offset + 12 <= b.length) {
      const size = b.readUInt32BE(offset), type = b.toString('ascii', offset + 4, offset + 8)
      if (size > b.length - offset - 12) throw Error('Повреждён PNG')
      if (type === 'IDAT') data = true
      offset += size + 12
      if (type === 'IEND') { if (size !== 0) throw Error('Повреждён PNG'); end = true; break }
    }
    if (!end || !data || offset !== b.length) throw Error('Повреждён PNG')
    return dimensions('image/png', b.readUInt32BE(16), b.readUInt32BE(20))
  }
  if (b.length >= 4 && b[0] === 255 && b[1] === 216) {
    let offset = 2, info, orientation = 1
    while (offset < b.length) {
      if (b[offset++] !== 255) throw Error('Повреждён JPEG')
      while (b[offset] === 255) offset++
      const marker = b[offset++]
      if (marker === 217) break
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue
      if (offset + 2 > b.length) throw Error('Повреждён JPEG')
      const size = b.readUInt16BE(offset)
      if (size < 2 || offset + size > b.length) throw Error('Повреждён JPEG')
      if (marker === 225 && size >= 8 && b.toString('hex', offset + 2, offset + 8) === '457869660000') orientation = exifOrientation(b.subarray(offset + 2, offset + size))
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {
        if (size < 8) throw Error('Повреждён JPEG')
        info = dimensions('image/jpeg', b.readUInt16BE(offset + 5), b.readUInt16BE(offset + 3))
      }
      if (marker === 218) {
        if (!info || b[b.length - 2] !== 255 || b[b.length - 1] !== 217) throw Error('Повреждён JPEG')
        return orientation >= 5 ? dimensions(info.mime, info.height, info.width) : info
      }
      offset += size
    }
    throw Error('Повреждён JPEG')
  }
  if (b.length >= 20 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    if (b.readUInt32LE(4) + 8 !== b.length) throw Error('Повреждён WebP')
    let offset = 12, info, hasImage = false
    while (offset + 8 <= b.length) {
      const type = b.toString('ascii', offset, offset + 4), size = b.readUInt32LE(offset + 4), at = offset + 8
      if (size > b.length - at) throw Error('Повреждён WebP')
      if (type === 'VP8X' && size === 10) info = dimensions('image/webp', b.readUIntLE(at + 4, 3) + 1, b.readUIntLE(at + 7, 3) + 1)
      else if (type === 'VP8L' && size >= 5 && b[at] === 47) {
        const bits = b.readUInt32LE(at + 1)
        const actual = dimensions('image/webp', (bits & 16383) + 1, ((bits >>> 14) & 16383) + 1)
        info ||= actual; hasImage = true
      } else if (type === 'VP8 ' && size >= 10 && b.subarray(at + 3, at + 6).equals(Buffer.from([157, 1, 42]))) {
        const actual = dimensions('image/webp', b.readUInt16LE(at + 6) & 16383, b.readUInt16LE(at + 8) & 16383)
        info ||= actual; hasImage = true
      } else if (type === 'ANMF') hasImage = true
      offset = at + size + (size % 2)
    }
    if (offset !== b.length || !info || !hasImage) throw Error('Повреждён WebP')
    return info
  }
  throw Error('Поддерживаются только PNG, JPEG и WebP')
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value) }
function whole(value) { return Number.isInteger(value) && value > 0 }
async function transformImage(buffer, options = {}, render, paint) {
  const info = imageInfo(buffer)
  if (!object(options) || Object.keys(options).some(k => !['crop','width','height','rotate','flip','format','quality'].includes(k))) throw Error('Некорректные параметры изображения')
  const crop = options.crop === undefined ? { x: 0, y: 0, width: info.width, height: info.height } : options.crop
  if (!object(crop) || Object.keys(crop).some(k => !['x','y','width','height'].includes(k)) || !Number.isInteger(crop.x) || !Number.isInteger(crop.y) || crop.x < 0 || crop.y < 0 || !whole(crop.width) || !whole(crop.height) || crop.x + crop.width > info.width || crop.y + crop.height > info.height) throw Error('Обрезка выходит за границы изображения')
  if (options.rotate !== undefined && ![90,180,270].includes(options.rotate)) throw Error('Недопустимый угол поворота')
  if (options.flip !== undefined && !['horizontal','vertical'].includes(options.flip)) throw Error('Недопустимое отражение')
  if (options.format !== undefined && !['png','jpeg','webp'].includes(options.format)) throw Error('Недопустимый формат изображения')
  if (options.quality !== undefined && (typeof options.quality !== 'number' || !Number.isFinite(options.quality) || options.quality < 0 || options.quality > 1)) throw Error('Качество должно быть от 0 до 1')
  for (const k of ['width','height']) if (options[k] !== undefined && !whole(options[k])) throw Error('Нужны целые положительные размеры')
  const turn = options.rotate === 90 || options.rotate === 270
  const rw = turn ? crop.height : crop.width, rh = turn ? crop.width : crop.height
  const width = options.width ?? (options.height ? Math.max(1, Math.round(rw * options.height / rh)) : rw)
  const height = options.height ?? (options.width ? Math.max(1, Math.round(rh * options.width / rw)) : rh)
  const mime = 'image/' + (options.format || 'png')
  dimensions(mime, width, height)
  if (typeof render !== 'function') throw Error('Рендерер изображения недоступен')
  const data = await render(renderImage, { dataUrl: 'data:' + info.mime + ';base64,' + buffer.toString('base64'), crop: { x: crop.x, y: crop.y, width: crop.width, height: crop.height }, rotate: options.rotate || 0, flip: options.flip || '', width, height, mime, quality: options.quality ?? 0.92, ...(paint ? {paint} : {}) })
  if (typeof data !== 'string' || !data.startsWith('data:' + mime + ';base64,')) throw Error('Рендерер вернул неверный формат')
  const output = decodeBase64(data.slice(data.indexOf(',') + 1))
  const actual = imageInfo(output)
  if (actual.width !== width || actual.height !== height || actual.mime !== mime) throw Error('Рендерер вернул неверные размеры')
  return output
}
async function renderImage({ dataUrl, crop, rotate, flip, width, height, mime, quality, paint }) {
    const image = await new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(Error('Не удалось декодировать изображение'))
      img.src = dataUrl
    })
    const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c }
    const source = canvas(crop.width, crop.height)
    source.getContext('2d').drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height)
    if (paint) {
      const ctx = source.getContext('2d')
      const pixels = ctx.getImageData(0, 0, width, height)
      if (!window.demPaintPixels(pixels, paint)) throw Error('Укажите область перекраски на фото.')
      ctx.putImageData(pixels, 0, 0)
      const png = source.toDataURL('image/png')
      source.width = source.height = 0
      return png
    }
    const turn = rotate === 90 || rotate === 270
    const oriented = canvas(turn ? crop.height : crop.width, turn ? crop.width : crop.height)
    const ctx = oriented.getContext('2d')
    ctx.translate(oriented.width / 2, oriented.height / 2)
    // Reflection follows rotation in the coordinates of the rotated image.
    ctx.scale(flip === 'horizontal' ? -1 : 1, flip === 'vertical' ? -1 : 1)
    ctx.rotate((rotate || 0) * Math.PI / 180)
    ctx.drawImage(source, -source.width / 2, -source.height / 2)
    const result = canvas(width, height), out = result.getContext('2d')
    if (mime === 'image/jpeg') { out.fillStyle = '#ffffff'; out.fillRect(0, 0, width, height) }
    out.drawImage(oriented, 0, 0, width, height)
    const value = result.toDataURL(mime, quality)
    source.width = source.height = oriented.width = oriented.height = result.width = result.height = 0
    return value
}

function config(profile) {
  if (!object(profile) || !['openai','ollama','anthropic','responses'].includes(profile.type)) throw Error('Неизвестный тип подключения')
  let u
  try { u = new URL(profile.url) } catch { throw Error('Нужен полный адрес HTTP(S)') }
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error('Нужен адрес HTTP(S) без пароля и параметров')
  if (typeof profile.model !== 'string' || !profile.model.trim() || profile.model.length > 256 || /[\r\n]/.test(profile.model)) throw Error('Выберите модель')
  if (profile.key !== undefined && (typeof profile.key !== 'string' || profile.key.length > 16384 || /[\r\n]/.test(profile.key))) throw Error('Некорректный ключ подключения')
  const loopback = u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(u.hostname)
  if (profile.key && u.protocol !== 'https:' && !loopback) throw Error('Ключ API можно передавать только по HTTPS или на loopback')
  if (profile.type === 'responses' && u.origin !== 'https://api.openai.com') throw Error('Подключение ChatGPT допускает только официальный API OpenAI')
  let base = u.href.replace(/\/+$/, '')
  if (profile.type === 'ollama') base = base.replace(/\/(?:api(?:\/chat)?|v1)$/i, '')
  else {
    base = base.replace(/\/(?:chat\/completions|images\/(?:generations|edits)|responses|messages)$/i, '')
    if (new URL(base).pathname === '/') base += '/v1'
  }
  return { ...profile, base, model: profile.model.trim(), key: profile.key || '' }
}
function promptText(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 32000) throw Error('Нужен запрос длиной до 32000 символов')
  return value
}
function decodeBase64(value) {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(MAX_BYTES / 3) * 4 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error('Сервер вернул некорректные данные изображения')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw Error('Сервер вернул некорректные данные изображения')
  imageInfo(bytes)
  return bytes
}
async function readJson(response, signal) {
  const length = response.headers?.get('content-length')
  if (length && Number(length) > MAX_RESPONSE) { await response.body?.cancel().catch(() => {}); throw Error('Ответ превышает допустимый размер') }
  if (!response.body?.getReader) throw Error('Пустой ответ сервера')
  const reader = response.body.getReader(), chunks = []
  let size = 0
  try {
    while (true) {
      if (signal.aborted) throw Error('Запрос остановлен')
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE) { await reader.cancel(); throw Error('Ответ превышает допустимый размер') }
      chunks.push(Buffer.from(value))
    }
  } finally { reader.releaseLock() }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw Error('Сервер вернул некорректный JSON') }
}
async function request(p, path, body, signal) {
  if (signal?.aborted) throw Error('Запрос остановлен')
  const timer = AbortSignal.timeout(180000)
  const combined = signal ? AbortSignal.any([signal, timer]) : timer
  const multipart = body instanceof FormData
  const headers = multipart ? {} : { 'Content-Type': 'application/json' }
  if (p.type === 'anthropic') { headers['anthropic-version'] = '2023-06-01'; if (p.key) headers['x-api-key'] = p.key }
  else if (p.key) headers.Authorization = 'Bearer ' + p.key
  let r
  try {
    r = await fetch(p.base + path, { method: 'POST', headers, body: multipart ? body : JSON.stringify(body), signal: combined, redirect: 'error' })
    if (r.redirected || (r.status >= 300 && r.status < 400)) throw Error('Сервер перенаправил запрос; перенаправления запрещены')
    if (!r.ok) {
      await r.body?.cancel().catch(() => {})
      throw Object.assign(Error('HTTP ' + r.status + '. Проверьте подключение, модель и доступ к API'),
        { status: r.status, expired: r.status === 401 })
    }
    return await readJson(r, combined)
  } catch (e) {
    if (combined.aborted) throw Error('Запрос остановлен или превышено время ожидания')
    if (/^HTTP \d|перенаправ|допустимый размер|некорректный JSON|Пустой ответ/.test(e.message)) throw e
    throw Error('Не удалось получить ответ от сервера')
  }
}
function cleanText(text, key) {
  if (typeof text !== 'string' || !text.trim() || text.length > 200000) throw Error('Сервер не вернул текст анализа')
  return key ? text.split(key).join('•••') : text
}
async function describeImage(profile, buffer, prompt, signal) {
  const p = config(profile), info = imageInfo(buffer), text = promptText(prompt)
  const base64 = buffer.toString('base64'), dataUrl = 'data:' + info.mime + ';base64,' + base64
  let path, body
  if (p.type === 'ollama') { path = '/api/chat'; body = { model: p.model, stream: false, messages: [{ role: 'user', content: text, images: [base64] }] } }
  else if (p.type === 'anthropic') { path = '/messages'; body = { model: p.model, max_tokens: 4096, messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: info.mime, data: base64 } }] }] } }
  else if (p.type === 'responses') { path = '/responses'; body = { model: p.model, store: false, input: [{ role: 'user', content: [{ type: 'input_text', text }, { type: 'input_image', image_url: dataUrl }] }] } }
  else { path = '/chat/completions'; body = { model: p.model, stream: false, messages: [{ role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: dataUrl } }] }] } }
  const result = await request(p, path, body, signal)
  let answer
  if (p.type === 'ollama') answer = result?.message?.content
  else if (p.type === 'anthropic') answer = result?.content?.filter(x => x.type === 'text').map(x => x.text).join('\n')
  else if (p.type === 'responses') answer = result?.output?.filter(x => x.type === 'message').flatMap(x => Array.isArray(x.content) ? x.content : []).filter(x => x.type === 'output_text').map(x => x.text).join('\n')
  else answer = result?.choices?.[0]?.message?.content
  return cleanText(answer, p.key)
}
async function generateImage(profile, prompt, sourceBufferOrNull, signal) {
  const p = config(profile), text = promptText(prompt)
  if (p.type !== 'openai') throw Error('Для генерации выберите OpenAI-совместимый Images API')
  const modern = /(?:^|\/)gpt-image(?:-|$)/i.test(p.model)
  let body, path
  if (sourceBufferOrNull !== null && sourceBufferOrNull !== undefined) {
    const info = imageInfo(sourceBufferOrNull)
    body = new FormData()
    body.set('model', p.model); body.set('prompt', text); body.set('n', '1')
    if (!modern) body.set('response_format', 'b64_json')
    body.set('image', new Blob([sourceBufferOrNull], { type: info.mime }), 'source.' + info.mime.split('/')[1])
    path = '/images/edits'
  } else {
    body = { model: p.model, prompt: text, n: 1 }
    if (!modern) body.response_format = 'b64_json'
    path = '/images/generations'
  }
  const result = await request(p, path, body, signal)
  const value = result?.data?.[0]?.b64_json
  if (!value) throw Object.assign(Error('Сервис не вернул изображение в формате b64_json'), { code:'NO_IMAGE' })
  return decodeBase64(value)
}
module.exports = { imageInfo, transformImage, describeImage, generateImage, renderImage }

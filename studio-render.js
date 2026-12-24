'use strict'
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { renderImage, imageInfo } = require('./images')
const MAX_JSON = 32 * 1024 * 1024
const MAX_PDF_PIXELS = 48000000

function encode(value) {
  let json
  try { json = JSON.stringify(value) } catch { throw Error('Некорректные данные рендера') }
  if (!json || Buffer.byteLength(json) > MAX_JSON) throw Error('Данные рендера превышают 32 МиБ')
  return json
}
async function printSlides({ deck, pixelWidth, pixelHeight }) {
  if (!window.demStudio || typeof window.demStudio.drawSlide !== 'function') throw Error('Рендерер слайдов недоступен')
  document.body.replaceChildren()
  document.documentElement.style.setProperty('--slide-width', deck.width + 'in')
  document.documentElement.style.setProperty('--slide-height', deck.height + 'in')
  let bytes = 0
  for (const slide of deck.slides) {
    const canvas = document.createElement('canvas')
    canvas.width = pixelWidth; canvas.height = pixelHeight
    await window.demStudio.drawSlide(canvas, { width: deck.width, height: deck.height, count: deck.slides.length, slide })
    const dataUrl = canvas.toDataURL('image/png')
    bytes += dataUrl.length
    canvas.width = canvas.height = 0
    if (bytes > 64 * 1024 * 1024) throw Error('PDF превышает лимит памяти: 64 МиБ изображений')
    const page = document.createElement('section')
    page.className = 'dem-print-page'
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    page.append(image)
    document.body.append(page)
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  return true
}
function validateDeck(deck) {
  if (!deck || !Number.isFinite(deck.width) || !Number.isFinite(deck.height) || deck.width < 1 || deck.height < 1 || deck.width > 56 || deck.height > 56 || !Array.isArray(deck.slides) || !deck.slides.length || deck.slides.length > 40)
    throw Error('Для PDF нужны 1–40 слайдов размером от 1 до 56 дюймов')
  const scale = Math.min(120, 4096 / deck.width, 4096 / deck.height)
  const pixelWidth = Math.max(1, Math.round(deck.width * scale)), pixelHeight = Math.max(1, Math.round(deck.height * scale))
  if (pixelWidth * pixelHeight > 8000000 || pixelWidth * pixelHeight * deck.slides.length > MAX_PDF_PIXELS)
    throw Error('PDF превышает лимит памяти: до 8 Мп на слайд и 48 Мп суммарно. Экспортируйте меньше слайдов')
  for (const slide of deck.slides) {
    if (!slide || typeof slide !== 'object' || !Array.isArray(slide.elements) || slide.elements.length > 2000) throw Error('Некорректные элементы слайда')
    for (const el of slide.elements) {
      if (!el || !['text', 'image', 'rect'].includes(el.type)) throw Error('Некорректный элемент слайда')
      if (el.type === 'image') {
        if (typeof el.dataUrl !== 'string' || el.dataUrl.length > 24 * 1024 * 1024 ||
            !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(el.dataUrl))
          throw Error('Для PDF нужны встроенные изображения PNG, JPEG, GIF или WebP. Замените неподдерживаемые изображения.')
        const bytes = Buffer.from(el.dataUrl.slice(el.dataUrl.indexOf(',') + 1), 'base64')
        if (el.dataUrl.startsWith('data:image/gif;')) {
          if (bytes.length < 13 || bytes.length > 16 * 1024 * 1024 ||
              !/^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) throw Error('Некорректный GIF')
          const w = bytes.readUInt16LE(6), h = bytes.readUInt16LE(8)
          if (!w || !h || w > 16384 || h > 16384 || w * h > 32000000) throw Error('Размер GIF не поддерживается')
        } else if (!el.dataUrl.startsWith('data:' + imageInfo(bytes).mime + ';'))
          throw Error('Неверный тип изображения')
      }
    }
  }
  return { deck, pixelWidth, pixelHeight }
}
function createRenderer(BrowserWindow) {
  if (typeof BrowserWindow !== 'function') throw Error('BrowserWindow недоступен')
  const files = ['studio-render.html', 'studio-render.css', 'studio-segment.js', 'studio-ui.js'].map(file => pathToFileURL(path.join(__dirname, file)).href)
  const allowed = new Set(files)
  async function run(fn, arg, signal, pdfOptions) {
    if (signal?.aborted) throw Error('Рендер остановлен')
    const json = encode(arg)
    const win = new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, backgroundThrottling: false, partition: 'dem-studio-render' } })
    const wc = win.webContents
    let timer, abort
    try {
      wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      wc.session.setPermissionCheckHandler(() => false)
      wc.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowed.has(details.url) && !details.url.startsWith('data:image/') }))
      wc.setWindowOpenHandler(() => ({ action: 'deny' }))
      wc.on('will-navigate', event => event.preventDefault())
      wc.on('will-redirect', event => event.preventDefault())
      wc.on('will-attach-webview', event => event.preventDefault())
      const stopped = new Promise((_, reject) => {
        const stop = message => { reject(Error(message)); if (!win.isDestroyed()) win.destroy() }
        abort = () => stop('Рендер остановлен')
        signal?.addEventListener('abort', abort, { once: true })
        timer = setTimeout(() => stop('Превышено время рендера: 90 секунд'), 90000)
        wc.once('render-process-gone', () => stop('Процесс рендера завершился'))
      })
      const work = (async () => {
        await win.loadFile(path.join(__dirname, 'studio-render.html'))
        if (signal?.aborted) throw Error('Рендер остановлен')
        const result = await wc.executeJavaScript('(' + Function.prototype.toString.call(fn) + ')(' + json + ')', false)
        if (!pdfOptions) return result
        const buffer = await wc.printToPDF(pdfOptions)
        if (!Buffer.isBuffer(buffer) || buffer.length > 64 * 1024 * 1024) throw Error('PDF превышает 64 МиБ')
        return buffer
      })()
      return await Promise.race([work, stopped])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (!win.isDestroyed()) win.destroy()
    }
  }
  return {
    async render(fn, arg, signal) {
      if (fn !== renderImage) throw Error('Можно выполнять только доверенную функцию рендера изображения')
      return run(renderImage, arg, signal)
    },
    async pdf(deck, signal) {
      const arg = validateDeck(deck)
      return run(printSlides, arg, signal, { pageSize: { width: deck.width, height: deck.height }, margins: { top: 0, bottom: 0, left: 0, right: 0 }, printBackground: true, displayHeaderFooter: false, preferCSSPageSize: false })
    },
  }
}
module.exports = { createRenderer }

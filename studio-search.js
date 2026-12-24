'use strict'

const { randomUUID, createHash } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { imageInfo } = require('./images')
const { publisherUrl, downloadOriginal:fetchOriginal } = require('./studio-original')

const SEARCH = 'https://yandex.ru/images/search'
const MAX_RESULTS = 3
const MAX_CANDIDATES = 10
const MAX_PAGES = 4
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const UNAVAILABLE = 'Не удалось получить результаты Яндекс Картинок. Повторите поиск позже.'
const CAPTCHA = 'Яндекс Картинки запросили CAPTCHA. Поиск остановлен. Повторите его позже.'

function searchKeywords(query) {
  if (typeof query !== 'string' || query.length > 240 || !/^[\p{L}\p{M}\p{N} ’'-]+$/u.test(query) ||
      !/[\p{L}\p{N}]/u.test(query))
    throw Error('Введите ключевые слова для поиска изображений без ссылок и адресов.')
  return query.trim().replace(/ +/g, ' ')
}

function searchAddress(keywords, page) {
  return SEARCH + '?text=' + encodeURIComponent(keywords) + (page ? '&p=' + page : '')
}

function challenge(value) {
  try {
    const url = new URL(value)
    return url.origin === 'https://yandex.ru' && /^\/(?:showcaptcha|checkcaptcha|captcha)(?:\/|$)/.test(url.pathname)
  } catch { return false }
}

// Serialized into an isolated Chromium world. Read only image result links,
// never scripts, hidden application state or markup supplied by a source site.
function readImageCards() {
  if (document.querySelector('form[action*="captcha"], .CheckboxCaptcha, .SmartCaptcha') ||
      /вы не робот|подтвердите, что вы не робот|are you a robot/i.test(document.title))
    return {state:'captcha'}
  const items = []
  for (const link of document.querySelectorAll('a[href*="img_url="]')) {
    if (link.closest('.AdvPremium, .SerpItem_type_adv, [data-advertisement], [data-promo]')) continue
    const img = link.querySelector('img')
    if (!img || !link.href || link.href.length > 8192) continue
    const preview = img.currentSrc || img.src || img.getAttribute('data-src')
    if (!preview || preview.length > 512) continue
    items.push({
      href:link.href, preview, title:(img.alt || link.title || '').slice(0,240),
      description:(link.title || link.getAttribute('aria-label') || '').slice(0,320),
      width:img.naturalWidth || img.width, height:img.naturalHeight || img.height,
    })
    if (items.length >= 80) break
  }
  if (items.length) return {state:'ready',items}
  if (document.querySelector('.EmptySearchResults, .SerpEmpty, .EmptySerp') ||
      /ничего не нашлось|ничего не найдено|no (?:images|results) found/i.test(document.body?.innerText || ''))
    return {state:'empty'}
  return {state:'waiting'}
}
const extraction = [{ code:'(' + readImageCards.toString() + ')()' }]

// The isolated search session is only allowed to load Yandex thumbnails.
function thumbnail(value) {
  if (typeof value !== 'string' || value.length > 512) return null
  const match = /^https:\/\/avatars\.mds\.yandex\.net\/i\?id=([a-zA-Z0-9_-]{10,256})&n=(\d{1,3})$/.exec(value)
  return match && {url:value,id:match[1]}
}
function sourceLink(value, preview) {
  const url = publisherUrl(value)
  const host = url.hostname.replace(/\.$/, '')
  const original = url.href
  // A dynamic original may rely on a query containing tokens. Reference
  // its Yandex preview instead of storing those parameters or a broken URL.
  const dynamic = url.search && !/\.(?:png|webp|jpe?g|gif|avif)$/i.test(url.pathname)
  url.search = ''
  url.hash = ''
  return {host, original, href:dynamic ? preview : url.href}
}
function cleanText(value, limit) {
  if (typeof value !== 'string') return ''
  return value.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/gi, '')
    .replace(/[<>\p{Cc}\p{Cf}\s]+/gu,' ').trim().slice(0,limit)
}
function candidate(row, keywords) {
  try {
    const image = thumbnail(row.preview)
    if (!image || typeof row.href !== 'string' || row.href.length > 8192) return null
    const link = new URL(row.href)
    if (link.origin + link.pathname !== SEARCH || link.username || link.password ||
        link.searchParams.getAll('img_url').length !== 1 ||
        (link.searchParams.has('text') && link.searchParams.get('text') !== keywords)) return null
    const source = sourceLink(link.searchParams.get('img_url'),image.url)
    if (!source) return null
    const title = cleanText(row.title,240) || keywords
    const description = cleanText(row.description,320)
    const dimensions = Number.isInteger(row.width) && Number.isInteger(row.height) &&
      row.width > 0 && row.height > 0 && row.width <= 16384 && row.height <= 16384
    const entry = Object.freeze({title, description:description === title ? '' : description,
      source:source.href, credit:'Яндекс Картинки · ' + source.host,
      width:dimensions ? row.width : 0, height:dimensions ? row.height : 0})
    return {entry,image,original:source.original}
  } catch { return null }
}
function photoKey(source) {
  return source.replace(/[-_]+(?:edited|cropped|\((?:edited|cropped)\))(?=\.(?:jpe?g|png|webp)$)/i, '')
}

async function readListing(wc, url, signal) {
  try { await wc.loadURL(url) }
  catch { signal.throwIfAborted(); throw Error(UNAVAILABLE) }
  function verify() {
    signal.throwIfAborted()
    const current = wc.getURL()
    if (challenge(current)) throw Error(CAPTCHA)
    if (current !== url) throw Error('Адрес поиска Яндекс Картинок изменился. Повторите запрос.')
  }
  for (let attempt=0; attempt<24; attempt++) {
    verify()
    if (!wc.isLoadingMainFrame()) {
      const result = await wc.executeJavaScriptInIsolatedWorld(10, extraction)
      verify()
      if (result?.state === 'captcha') throw Error(CAPTCHA)
      if (result?.state === 'empty') return []
      if (result?.state === 'ready' && Array.isArray(result.items)) return result.items.slice(0,80)
    }
    await delay(250,null,{signal})
  }
  throw Error(UNAVAILABLE)
}

// Electron Session.fetch uses Chromium's network stack. Stream only the
// validated CDN preview, without cookies, redirects or a third-party referrer.
async function readPreview(scope, url, maxBytes, signal) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  const response = await scope.fetch(url, {
    credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', cache:'no-store', signal:request,
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  // Electron Session.fetch can leave Response.url empty. The session guard
  // allows only this exact URL and redirects are disabled on the request.
  if (!response.ok || response.redirected || (response.url && response.url !== url) ||
      !MIME_TYPES.includes(mime) ||
      Number(response.headers.get('content-length')) > maxBytes || !response.body) {
    await response.body?.cancel()
    throw Error('Недопустимый ответ Яндекс Картинок')
  }
  const reader = response.body.getReader(), chunks = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) throw Error('Изображение превышает допустимый размер')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const bytes = Buffer.concat(chunks,length)
  const info = imageInfo(bytes)
  if (info.mime !== mime || info.width > 4096 || info.height > 4096 || info.width * info.height > 8 * 1024 * 1024)
    throw Error('Недопустимое изображение Яндекс Картинок')
  return bytes
}

function createImageSearch({ WebContentsView, session, downloadOriginal = fetchOriginal }) {
  let clearedPartition
  // Full publisher URLs may be signed. Keep them out of credits, prompts
  // and IPC. Only the exact preview returned below unlocks its original.
  const validated = new WeakMap(), originals = new WeakMap()

  async function withSession(signal, use) {
    signal?.throwIfAborted()
    const partition = clearedPartition || 'dem-studio-image-search-' + randomUUID()
    clearedPartition = undefined
    const scope = session.fromPartition(partition, {cache:false})
    const stop = new AbortController()
    const lifetime = signal ? AbortSignal.any([signal,stop.signal]) : stop.signal
    const timer = setTimeout(() => stop.abort(Error('Яндекс не ответил вовремя. Повторите поиск позже.')),30000)
    const deny = event => event.preventDefault()
    const guest = {scope,stop,lifetime}
    let onAbort
    try {
      scope.setPermissionRequestHandler((_wc,_permission,callback) => callback(false))
      scope.setPermissionCheckHandler(() => false)
      scope.setDevicePermissionHandler(() => false)
      scope.on('will-download',deny)
      scope.webRequest.onBeforeRequest(({url,resourceType,method},callback) => {
        const allowed = method === 'GET' && !lifetime.aborted && (guest.preview
          ? url === guest.preview && resourceType !== 'mainFrame'
          : resourceType === 'mainFrame' ? url === guest.page
          : ['script','stylesheet','font'].includes(resourceType) && url.startsWith('https://yastatic.net/'))
        callback({cancel:!allowed})
      })
      const cancelled = new Promise((_,reject) => {
        onAbort = () => reject(lifetime.reason)
        lifetime.addEventListener('abort',onAbort,{once:true})
      })
      return await Promise.race([cancelled,use(guest)])
    } finally {
      clearTimeout(timer)
      if (onAbort) lifetime.removeEventListener('abort',onAbort)
      stop.abort()
      const wc = guest.view?.webContents
      if (wc && !wc.isDestroyed()) wc.close({waitForBeforeUnload:false})
      void scope.clearStorageData().then(() => {
        scope.removeListener('will-download',deny)
        scope.webRequest.onBeforeRequest(null)
        clearedPartition ||= partition
      }).catch(() => { /* Retire a partition that could not be cleared. */ })
    }
  }

  function listingView(guest) {
    const {scope,stop} = guest
    // No browser window or preload. Defer image traffic until after ranking.
    const view = guest.view = new WebContentsView({webPreferences:{
      session:scope, sandbox:true, contextIsolation:true, nodeIntegration:false, webviewTag:false,
      webSecurity:true, disableDialogs:true, offscreen:true, backgroundThrottling:false, images:false,
    }})
    const size = {width:1280,height:840}
    view.setBounds({x:0,y:0,...size})
    const wc = view.webContents
    wc.setFrameRate(15)
    wc.setAudioMuted(true)
    wc.setWindowOpenHandler(() => ({action:'deny'}))
    wc.on('dom-ready',() => {
      if (guest.lifetime.aborted || wc.isDestroyed()) return
      try {
        wc.enableDeviceEmulation({screenPosition:'desktop',screenSize:size,viewSize:size,
          viewPosition:{x:0,y:0},deviceScaleFactor:1,scale:1})
      } catch { stop.abort(Error(UNAVAILABLE)) }
    })
    const guard = (event,url) => {
      if (url !== guest.page) event.preventDefault()
      if (challenge(url)) stop.abort(Error(CAPTCHA))
    }
    wc.on('will-navigate',guard)
    wc.on('will-redirect',guard)
    wc.on('login',(event,_details,_auth,callback) => { event.preventDefault(); callback() })
    wc.once('render-process-gone',() => stop.abort(Error(UNAVAILABLE)))
    wc.once('destroyed',() => stop.abort(Error(UNAVAILABLE)))
    return wc
  }

  async function search(query, signal) {
    const candidates = await search.candidates(query,signal)
    return search.download(candidates,signal)
  }
  search.candidates = async (query, signal, excludedSources = new Set()) => {
    signal?.throwIfAborted()
    const keywords = searchKeywords(query)
    return withSession(signal,async guest => {
      const wc = listingView(guest)
      const results = [], seen = new Set(Array.from(excludedSources,photoKey)), previews = new Set()
      for (let page=0; page<MAX_PAGES; page++) {
        guest.page = searchAddress(keywords,page)
        const rows = await readListing(wc,guest.page,guest.lifetime)
        if (!rows.length) break
        const previous = previews.size
        for (const row of rows) {
          const hit = candidate(row,keywords)
          if (!hit || previews.has(hit.image.id)) continue
          previews.add(hit.image.id)
          const key = photoKey(hit.entry.source)
          if (seen.has(key)) continue
          seen.add(key)
          validated.set(hit.entry,{preview:hit.image.url, original:hit.original})
          results.push(hit.entry)
          if (results.length === MAX_CANDIDATES) return results
        }
        if (previews.size === previous || results.length >= MAX_RESULTS) break
      }
      return results
    })
  }
  search.download = async (orderedCandidates, signal, maxBytesPerImage = MAX_IMAGE_BYTES, excludedHashes = new Set()) => {
    signal?.throwIfAborted()
    if (!Array.isArray(orderedCandidates) || !Number.isSafeInteger(maxBytesPerImage) || maxBytesPerImage < 0)
      throw Error('Некорректные параметры загрузки изображений')
    const maxBytes = Math.min(maxBytesPerImage,MAX_IMAGE_BYTES)
    const entries = [...new Set(orderedCandidates.filter(entry => validated.has(entry)))].slice(0,MAX_CANDIDATES)
    if (!maxBytes || !entries.length) return []
    return withSession(signal,async guest => {
      const results = [], seen = new Set(excludedHashes)
      for (const entry of entries) {
        guest.lifetime.throwIfAborted()
        const {preview, original} = validated.get(entry)
        guest.preview = preview
        try {
          const data = await readPreview(guest.scope,guest.preview,maxBytes,guest.lifetime)
          guest.lifetime.throwIfAborted()
          const hash = createHash('sha256').update(data).digest('hex')
          if (seen.has(hash)) continue
          seen.add(hash)
          const {title,source,credit} = entry
          const hit = Object.freeze({title,source,credit,data})
          originals.set(hit,original)
          results.push(hit)
        } catch { guest.lifetime.throwIfAborted() }
        finally { guest.preview = undefined }
        if (results.length === MAX_RESULTS) break
      }
      return results
    })
  }
  search.original = async (hit, signal) => {
    signal?.throwIfAborted()
    const url = originals.get(hit)
    if (!url) throw Error('Выберите оригинал из результатов поиска.')
    const bytes = await downloadOriginal(url,signal)
    signal?.throwIfAborted()
    const full = imageInfo(bytes), preview = imageInfo(hit.data)
    if (full.width * full.height < preview.width * preview.height)
      throw Error('Оригинал меньше миниатюры.')
    return bytes
  }
  return search
}

module.exports = { createImageSearch }

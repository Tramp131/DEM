'use strict'
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { readSearchResults } = require('./search-dom')

// The unattached search view has no preload or chat IPC. Only the application can
// choose the starting address and the fixed script run in an isolated world.
const extraction = [{ code: '(' + readSearchResults.toString() + ')()' }]
let clearedPartition = 'dem-public-search'
const challengePath = /^\/(?:showcaptcha|checkcaptcha|captcha)(?:\/|$)/
function locationType(value, query) {
  let url
  try { url = new URL(value) } catch { return '' }
  if (!['https://yandex.ru','https://www.yandex.ru'].includes(url.origin) ||
      url.username || url.password) return ''
  if (challengePath.test(url.pathname)) return 'captcha'
  return /^\/search\/?$/.test(url.pathname) && url.searchParams.getAll('text').length === 1 &&
    url.searchParams.get('text') === query ? 'search' : ''
}
function resourceAllowed(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /(?:^|\.)(?:yandex\.(?:ru|com|net)|ya\.ru|yastatic\.net|yandexcdn\.net|smartcaptcha\.yandexcloud\.net)$/i.test(url.hostname)
  } catch { return false }
}
async function searchYandex({ WebContentsView, session }, address, signal, progress = () => {}) {
  signal.throwIfAborted()
  const query = new URL(address).searchParams.get('text')
  if (!query?.trim() || address.length > 2048 ||
      address !== new URL('https://yandex.ru/search/?text=' + encodeURIComponent(query)).href)
    throw Error('Некорректный адрес поиска Яндекса')

  // Reuse a partition only once its previous storage has been cleared.
  // A slow or failed cleanup must not block cancellation or expose cookies.
  const partition = clearedPartition || 'dem-public-search-' + randomUUID()
  clearedPartition = null
  const scope = session.fromPartition(partition, { cache:false })
  scope.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  scope.setPermissionCheckHandler(() => false)
  scope.setDevicePermissionHandler?.(() => false)
  const denyDownload = event => event.preventDefault()
  scope.on('will-download', denyDownload)
  scope.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.resourceType === 'mainFrame'
      ? !!locationType(details.url, query) : resourceAllowed(details.url)
    callback({ cancel:!allowed })
  })
  let view, timer
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  const timeout = (ms, reason) => {
    clearTimeout(timer)
    timer = setTimeout(() => stop.abort(Error(reason)), ms)
  }
  async function collect() {
    const size = { width:1160, height:800 }
    view = new WebContentsView({
      webPreferences:{
        session:scope, sandbox:true, contextIsolation:true, nodeIntegration:false,
        webviewTag:false, backgroundThrottling:false, webSecurity:true,
        offscreen:true, disableDialogs:true,
      },
    })
    // A detached view still needs a viewport for responsive search layouts.
    view.setBounds({ x:0, y:0, ...size })
    const wc = view.webContents
    wc.setFrameRate(15)
    // Set Chromium's desktop viewport once its renderer is available.
    wc.on('dom-ready', () => {
      if (lifetime.aborted || wc.isDestroyed()) return
      try {
        wc.enableDeviceEmulation({
          screenPosition:'desktop', screenSize:size, viewSize:size,
          viewPosition:{ x:0, y:0 }, deviceScaleFactor:1, scale:1,
        })
      } catch { stop.abort(Error('Не удалось подготовить страницу поиска Яндекса.')) }
    })
    wc.setWindowOpenHandler(() => ({ action:'deny' }))
    wc.setAudioMuted(true)
    wc.on('will-navigate', (event, url) => {
      if (!locationType(url, query)) event.preventDefault()
    })
    wc.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
    wc.once('render-process-gone', () => stop.abort(Error('Процесс поиска завершил работу')))
    wc.once('destroyed', () => stop.abort(Error('Процесс поиска закрыт')))
    timeout(35000, 'Яндекс не вернул выдачу вовремя. Повторите поиск позже.')
    try { await wc.loadURL(address) }
    catch { lifetime.throwIfAborted(); throw Error('Не удалось загрузить выдачу Яндекса. Проверьте подключение к интернету.') }
    let firstReady, snapshot, sameSince
    const resetSnapshots = () => { firstReady = snapshot = sameSince = undefined }
    for (;;) {
      lifetime.throwIfAborted()
      if (wc.isLoadingMainFrame()) {
        resetSnapshots()
        await delay(300, null, { signal:lifetime })
        continue
      }
      const type = locationType(wc.getURL(), query)
      if (!type) throw Error('Адрес страницы поиска изменился. Данные не отправлены.')
      let page
      if (type === 'captcha') page = { state:'captcha' }
      else {
        try { page = await wc.executeJavaScriptInIsolatedWorld(10, extraction) }
        catch {
          lifetime.throwIfAborted()
          if (!wc.isLoadingMainFrame()) throw Error('Не удалось прочитать результаты Яндекса.')
          continue
        }
      }
      lifetime.throwIfAborted()
      const current = locationType(wc.getURL(), query)
      if (!current) throw Error('Изменился поисковый запрос. Данные не отправлены.')
      if (wc.isLoadingMainFrame() || type !== current) {
        resetSnapshots()
        continue
      }
      if (page?.state === 'ready') {
        const now = Date.now()
        firstReady ??= now
        const next = JSON.stringify(page)
        const unchanged = next === snapshot
        if (!unchanged) sameSince = now
        snapshot = next
        const hasLinks = page.results?.length > 0
        // Text cards can appear before their links. Give those a longer
        // quiet period, but keep changing results bounded as well.
        if ((unchanged && (hasLinks || now - sameSince >= 1400)) ||
            now - firstReady >= (hasLinks ? 1750 : 2450)) return page
      } else resetSnapshots()
      if (page?.state === 'empty') throw Error('Яндекс ничего не нашёл. Уточните поисковый запрос.')
      if (page?.state === 'captcha') {
        const message = 'Яндекс запросил CAPTCHA. Автоматический поиск остановлен. Повторите поиск позже.'
        progress({ status:message })
        throw Error(message)
      }
      await delay(350, null, { signal:lifetime })
    }
  }
  let onAbort
  const cancelled = new Promise((_,reject) => {
    onAbort = () => reject(lifetime.reason)
    lifetime.addEventListener('abort', onAbort, { once:true })
  })
  try {
    return await Promise.race([cancelled, collect()])
  } finally {
    lifetime.removeEventListener('abort', onAbort)
    clearTimeout(timer)
    if (view && !view.webContents.isDestroyed()) view.webContents.close()
    void scope.clearStorageData().then(() => {
      scope.removeListener('will-download', denyDownload)
      scope.webRequest.onBeforeRequest(null)
      clearedPartition ||= partition
    }).catch(() => { /* Retire this partition permanently. */ })
  }
}
module.exports = { searchYandex }

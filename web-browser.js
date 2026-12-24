'use strict'
const { randomUUID } = require('node:crypto')
const { isIP, BlockList } = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')
const { demPage } = require('./web-dom')
const { safeAddress } = require('./web-intent')
const { localUrl } = require('./alice-prompts')

const size = { width:1280, height:840 }
const idleMs = 15 * 60 * 1000
const noPage = () => Error('В фоновом браузере DEM нет открытой страницы. Укажите адрес, например /web прочитай https://example.org')
let clearedPartition = 'dem-web'

// Reject local names, IP literals and private DNS answers before loading a
// resource. Each request uses Chromium's own resolver for this session.
const restricted = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8],
  ['169.254.0.0',16], ['172.16.0.0',12], ['192.168.0.0',16], ['224.0.0.0',3],
]) restricted.addSubnet(network, bits)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
function publicIP(ip) {
  switch (isIP(ip)) {
    case 4: return !restricted.check(ip)
    case 6: return globalV6.check(ip, 'ipv6')
    default: return false
  }
}
async function publicHost(scope, host) {
  const ip = host.replace(/^\[|\]$/g, '')
  if (isIP(ip)) return publicIP(ip)
  const {endpoints} = await scope.resolveHost(host)
  return endpoints.length > 0 && endpoints.every(entry => publicIP(entry.address))
}
function publicUrl(value) {
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, '')
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        localUrl(url.origin) || /^(?:0\.|\[::(?:ffff:)?)/i.test(host) ||
        /\.(?:internal|home)$/i.test(host)) return null
    return url
  } catch { return null }
}
function address(value) {
  const url = publicUrl(safeAddress(value))
  if (!url) throw Error('Укажите адрес общедоступного сайта HTTP или HTTPS.')
  return url
}

// One detached Chromium view per explicitly opened site. No BrowserWindow,
// DOM bridge in the renderer, shared login state or extension listener.
function createBrowser({ WebContentsView, session }) {
  let current, idle
  function stop(reason) {
    clearTimeout(idle)
    const guest = current
    if (!guest) return
    current = null
    guest.ended.abort(reason || noPage())
    if (guest.view && !guest.view.webContents.isDestroyed()) guest.view.webContents.close()
    const { scope, partition, denyDownload } = guest
    void scope.clearStorageData().then(() => {
      scope.removeListener('will-download', denyDownload)
      scope.webRequest.onBeforeRequest(null)
      clearedPartition ||= partition
    }).catch(() => { /* Never reuse a partition after failed cleanup. */ })
  }
  function setIdle(value) {
    clearTimeout(idle)
    if (value && current) idle = setTimeout(stop, idleMs).unref()
  }
  function create(url) {
    const partition = clearedPartition || 'dem-web-' + randomUUID()
    clearedPartition = null
    const scope = session.fromPartition(partition, {cache:false})
    const denyDownload = event => event.preventDefault()
    const guest = current = { scope, partition, denyDownload, site:url.origin, ended:new AbortController() }
    const fail = () => {
      if (current === guest) stop(Error('Процесс фонового браузера завершился. Откройте страницу заново.'))
    }
    const allowed = value => publicUrl(value)?.origin === guest.site
    scope.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    scope.setPermissionCheckHandler(() => false)
    scope.setDevicePermissionHandler?.(() => false)
    scope.on('will-download', denyDownload)
    scope.webRequest.onBeforeRequest(({resourceType, url}, callback) => {
      const target = publicUrl(url)
      if (current !== guest || !target || (resourceType === 'mainFrame' && target.origin !== guest.site))
        return callback({cancel:true})
      publicHost(scope,target.hostname).then(
        ok => callback({cancel:!ok || current !== guest}),
        () => callback({cancel:true}),
      )
    })
    const view = guest.view = new WebContentsView({webPreferences:{
      session:scope, sandbox:true, contextIsolation:true, nodeIntegration:false,
      webviewTag:false, webSecurity:true, disableDialogs:true,
      offscreen:true, backgroundThrottling:false,
    }})
    view.setBounds({ x:0, y:0, ...size })
    const wc = view.webContents
    wc.setFrameRate(15)
    wc.setAudioMuted(true)
    wc.setWindowOpenHandler(() => ({action:'deny'}))
    wc.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
    wc.on('dom-ready', () => {
      if (current !== guest || wc.isDestroyed()) return
      try {
        wc.enableDeviceEmulation({screenPosition:'desktop', screenSize:size, viewSize:size,
          viewPosition:{x:0,y:0}, deviceScaleFactor:1, scale:1})
      } catch { fail() }
    })
    wc.on('will-navigate', (event, value) => { if (!allowed(value)) event.preventDefault() })
    wc.on('will-redirect', (event, value, _inPlace, main) => {
      if (main !== false && !allowed(value)) event.preventDefault()
    })
    wc.once('render-process-gone', fail)
    wc.once('destroyed', fail)
    return guest
  }
  function status() {
    const wc = current?.view.webContents
    if (!wc || wc.isDestroyed()) return {state:'off'}
    const url = wc.getURL()
    return publicUrl(url)?.origin === current.site ? {state:'connected',url} : {state:'off'}
  }
  // An unresponsive page may stall both loadURL and isolated-world execution.
  async function perform(guest, signal, action) {
    const lifetime = AbortSignal.any([signal, guest.ended.signal, AbortSignal.timeout(35000)])
    lifetime.throwIfAborted()
    let cancel
    const cancelled = new Promise((_,reject) => {
      cancel = () => reject(lifetime.reason)
      lifetime.addEventListener('abort',cancel,{once:true})
    })
    try {
      const result = await Promise.race([cancelled, action(guest.view.webContents, lifetime)])
      lifetime.throwIfAborted()
      return result
    } catch (error) {
      if (current === guest) stop()
      if (lifetime.reason?.name === 'TimeoutError') throw Error('Страница не ответила вовремя. Повторите запрос.')
      throw error
    } finally { lifetime.removeEventListener('abort',cancel) }
  }
  async function load(guest, url) {
    guest.site = url.origin
    try { await guest.view.webContents.loadURL(url.href) }
    catch { throw Error('Не удалось открыть страницу. Проверьте адрес и доступность сайта.') }
    if (current !== guest || status().state !== 'connected') throw Error('Адрес сайта изменился. Откройте страницу заново.')
  }
  async function open(value, signal) {
    signal.throwIfAborted()
    const url = address(value)
    stop()
    try {
      const guest = create(url)
      await perform(guest,signal,() => load(guest,url))
    } catch (error) { stop(); throw error }
  }
  async function request(command, signal) {
    const guest = current
    if (!guest) throw noPage()
    return perform(guest,signal,async (wc,lifetime) => {
      while (wc.isLoadingMainFrame()) await delay(100,null,{signal:lifetime})
      const before = status().url
      if (!before) throw noPage()
      const target = guest.snapshot?.elements.find(el => el.id === command.targetId)
      if (command.action === 'click' && (!target || guest.snapshot.pageId !== command.pageId ||
          guest.snapshot.url !== before)) throw Error('Страница изменилась. Уточните задание.')
      guest.snapshot = null
      const code = '(' + demPage.toString() + ')(' + JSON.stringify(command) + ',true)'
      let result
      try { result = await wc.executeJavaScriptInIsolatedWorld(10, [{code}]) }
      catch { throw Error('Не удалось прочитать страницу или элемент изменился.') }
      lifetime.throwIfAborted()
      if (command.action === 'inspect') {
        if (result?.url !== before || status().url !== before || wc.isLoadingMainFrame() ||
            typeof result.pageId !== 'string' || typeof result.text !== 'string' ||
            result.text.length > 12000 || !Array.isArray(result.elements) || result.elements.length > 80)
          throw Error('Страница изменилась при чтении. Повторите запрос.')
        result.elements = result.elements.filter(el => el.kind === 'button' ||
          (el.kind === 'link' && publicUrl(el.href)))
        guest.snapshot = result
        return result
      }
      if (target.kind === 'link') {
        if (result?.href !== target.href || status().url !== before) throw Error('Адрес ссылки изменился.')
        await load(guest,address(target.href))
        return { clicked:true, site:guest.site }
      }
      return { clicked:result?.clicked === true }
    })
  }
  return {open, request, status, stop, setIdle}
}
module.exports = { createBrowser }

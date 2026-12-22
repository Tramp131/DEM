'use strict'
importScripts('web-dom.js')

// The service worker keeps only one, tab-specific, in-memory connection.
const NETWORK_TIMEOUT = 8000
const POLL_TIMEOUT = 22000
const ACCESS_LOST = 'Выбранная вкладка недоступна. Получите новый код в DEM.'
const CONNECTION_LOST = 'Связь с DEM прервана. Получите новый код.'
let session = null
let lastError = ''

function originOf(url) {
  if (typeof url !== 'string' || url.length > 2048) return ''
  try {
    const parsed = new URL(url)
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.origin
  } catch {}
  return ''
}

async function activeTab(boundWindowId) {
  try {
    let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    let windowId
    // Chromium can temporarily return no last focused tab even while a normal
    // browser window has focus. If DEM has focus, stay within the paired window.
    if (tabs.length === 0) {
      const windows = await chrome.windows.getAll()
      const focused = windows.filter(window => window.focused)
      if (focused.length === 1 && focused[0].type === 'normal') {
        windowId = focused[0].id
      } else if (focused.length === 0 && windows.some(window => window.type === 'normal' && window.id === boundWindowId)) {
        windowId = boundWindowId
      }
      if (!Number.isInteger(windowId)) return null
      tabs = await chrome.tabs.query({ active: true, windowId })
    }
    if (tabs.length !== 1) return null
    const [tab] = tabs
    const origin = originOf(tab?.url)
    if (tab?.active && Number.isInteger(tab.id) && Number.isInteger(tab.windowId) &&
        (windowId === undefined || tab.windowId === windowId) && origin &&
        (!tab.pendingUrl || originOf(tab.pendingUrl) === origin)) return tab
  } catch {}
  return null
}

function connectedStatus(current) {
  return { state: current.state, site: current.origin, tabId: current.tabId, windowId: current.windowId, error: '' }
}

async function status() {
  if (session) return connectedStatus(session)
  const tab = await activeTab()
  if (session) return connectedStatus(session)
  return { state: 'off', site: originOf(tab?.url), tabId: tab?.id, windowId: tab?.windowId, error: lastError }
}

async function post(current, route, body, timeout = NETWORK_TIMEOUT, signal = current.abort.signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, timeout)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    const response = await fetch(`http://127.0.0.1:${current.port}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${current.secret}` },
      credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: controller.signal,
      body: JSON.stringify({ client: current.client, ...body }),
    })
    if (!response.ok) throw new Error(CONNECTION_LOST)
    const reply = await response.json()
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error(CONNECTION_LOST)
    return reply
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

async function revoke(current, error = '') {
  if (session !== current) return
  session = null
  lastError = error
  current.snapshot = null
  current.abort.abort()
  // If pairing was in flight, notify DEM after it settles so a late /connect
  // cannot leave an accepted pairing behind after a user's revocation.
  if (current.connection) {
    try { await current.connection } catch {}
    try { await post(current, 'disconnect', {}, NETWORK_TIMEOUT, null) } catch {}
  }
}

async function checkTab(current) {
  const tab = await activeTab(current.windowId)
  if (session !== current) throw new Error(ACCESS_LOST)
  if (!tab || tab.id !== current.tabId || tab.windowId !== current.windowId || originOf(tab.url) !== current.origin) {
    void revoke(current, ACCESS_LOST)
    throw new Error(ACCESS_LOST)
  }
  return tab
}

async function connect({ code, tabId, windowId, site }) {
  if (session) return status()
  const match = typeof code === 'string' && /^(\d{5})\.([A-Za-z0-9_-]{43})$/.exec(code.trim())
  if (!match || Number(match[1]) < 10000 || Number(match[1]) > 65535) {
    lastError = 'Неверный код. Скопируйте новый код подключения из DEM.'
    return status()
  }
  if (!Number.isInteger(tabId) || !Number.isInteger(windowId) || !site || originOf(site) !== site) {
    lastError = ACCESS_LOST
    return status()
  }
  const current = {
    state: 'connecting', port: Number(match[1]), secret: match[2], client: crypto.randomUUID(),
    abort: new AbortController(), seen: new Set(), snapshot: null, revision: 0, origin: site, tabId, windowId,
  }
  session = current
  lastError = ''
  try {
    const tab = await activeTab(windowId)
    if (session !== current) return status()
    if (!tab || tab.id !== tabId || tab.windowId !== windowId || originOf(tab.url) !== site) {
      void revoke(current, ACCESS_LOST)
      return status()
    }
    current.connection = post(current, 'connect', { url: tab.url, title: (tab.title || '').slice(0, 200) }, NETWORK_TIMEOUT, null)
    const reply = await current.connection
    if (session !== current) return status()
    if (reply.ok !== true) throw new Error(CONNECTION_LOST)
    await checkTab(current)
    current.state = 'connected'
    void poll(current)
  } catch {
    void revoke(current, 'Не удалось подключиться. Проверьте DEM и получите новый код.')
  }
  return status()
}

function validCommand(command) {
  if (typeof command.id !== 'string' || !command.id || command.id.length > 128) return false
  const keyCount = Object.keys(command).length
  if (command.action === 'inspect') return keyCount === 2
  return command.action === 'click' && keyCount === 4 &&
    typeof command.pageId === 'string' && command.pageId.length > 0 && command.pageId.length <= 128 &&
    typeof command.targetId === 'string' && /^\d{1,8}$/.test(command.targetId)
}

async function perform(current, command) {
  const tab = await checkTab(current)
  const snapshot = current.snapshot
  current.snapshot = null
  const action = command.action
  const revision = current.revision
  const target = { tabId: current.tabId, frameIds: [0] }
  const args = { action }
  if (action === 'click') {
    if (!snapshot || snapshot.revision !== revision || snapshot.url !== tab.url ||
        snapshot.pageId !== command.pageId || !snapshot.ids.has(command.targetId)) {
      throw new Error('Снимок страницы устарел. Получите его заново.')
    }
    if (snapshot.documentId) {
      delete target.frameIds
      target.documentIds = [snapshot.documentId]
    }
    args.pageId = command.pageId
    args.targetId = command.targetId
  }
  // demPage checks the page id, current DOM and visibility again in the
  // isolated world. The tab id is always the one explicitly paired by the user.
  let injection
  try {
    const results = await chrome.scripting.executeScript({ target, world: 'ISOLATED', func: demPage, args: [args] })
    injection = results[0]
  } catch {}
  const result = injection?.result
  const active = await checkTab(current)
  if (injection?.frameId !== 0 || !result) {
    if (action === 'inspect' && current.revision === revision) void revoke(current, ACCESS_LOST)
    throw new Error('Не удалось выполнить действие на странице. Получите новый снимок.')
  }
  if (action === 'inspect') {
    if (revision !== current.revision || active.url !== tab.url || originOf(result.url) !== current.origin ||
        typeof result.pageId !== 'string' || !Array.isArray(result.elements)) {
      throw new Error('Страница изменилась. Получите новый снимок.')
    }
    current.snapshot = { revision, url: tab.url, pageId: result.pageId, documentId: injection.documentId, ids: new Set(result.elements.map(item => item.id)) }
  } else if (result.clicked !== true) {
    throw new Error('Элемент не был нажат. Получите новый снимок.')
  }
  return result
}

async function poll(current) {
  try {
    while (session === current) {
      const command = await post(current, 'next', {}, POLL_TIMEOUT)
      if (session !== current) break
      if (Object.keys(command).length === 0) {
        await checkTab(current)
        continue
      }
      if (!validCommand(command) || current.seen.has(command.id)) throw new Error(CONNECTION_LOST)
      current.seen.add(command.id)
      let outcome
      try {
        outcome = { value: await perform(current, command) }
      } catch (error) {
        outcome = { error: error.message || 'Действие на странице не выполнено.' }
      }
      if (session !== current) break
      const reply = await post(current, 'result', { id: command.id, ...outcome })
      if (reply.ok !== true) throw new Error(CONNECTION_LOST)
    }
  } catch {
    void revoke(current, CONNECTION_LOST)
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('web-popup.html')) return false
  let operation
  if (message?.type === 'dem-web-status') operation = status()
  else if (message?.type === 'dem-web-connect') operation = connect(message)
  else if (message?.type === 'dem-web-disconnect') {
    if (session) void revoke(session)
    operation = status()
  } else return false
  operation.then(sendResponse, () => sendResponse({ state: 'off', site: '', error: CONNECTION_LOST }))
  return true
})

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (session?.windowId === windowId && session.tabId !== tabId) void revoke(session, ACCESS_LOST)
})
chrome.windows.onFocusChanged.addListener(windowId => {
  if (session?.windowId !== undefined && windowId !== chrome.windows.WINDOW_ID_NONE && session.windowId !== windowId) void revoke(session, ACCESS_LOST)
})
chrome.tabs.onRemoved.addListener(tabId => {
  if (session?.tabId === tabId) void revoke(session, ACCESS_LOST)
})
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  if (session?.tabId === removedTabId) void revoke(session, ACCESS_LOST)
})
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const current = session
  if (current?.tabId !== tabId) return
  if (change.url !== undefined || change.status === 'loading') {
    current.revision++
    current.snapshot = null
    if (originOf(change.url ?? tab.url) !== current.origin || (tab.pendingUrl && originOf(tab.pendingUrl) !== current.origin)) void revoke(current, ACCESS_LOST)
  }
})

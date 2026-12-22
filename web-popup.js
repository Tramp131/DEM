'use strict'
const statusLabel = document.getElementById('status')
const site = document.getElementById('site')
const pairing = document.getElementById('pairing')
const codeInput = document.getElementById('code')
const connectButton = document.getElementById('connect')
const disconnectButton = document.getElementById('disconnect')
const errorLabel = document.getElementById('error')
const labels = { off: 'Отключено', connecting: 'Подключение…', connected: 'Подключено' }
let current = { state: 'off', site: '', error: '' }
let sequence = 0
let pending = false
let refreshing = false

function render(value) {
  current = value
  statusLabel.dataset.state = value.state
  statusLabel.textContent = labels[value.state]
  site.textContent = value.site || 'Откройте страницу сайта'
  pairing.hidden = value.state !== 'off'
  connectButton.disabled = !value.site
  disconnectButton.hidden = value.state === 'off'
  disconnectButton.disabled = false
  errorLabel.textContent = value.error || ''
  errorLabel.hidden = !value.error
}

function renderError() {
  render({ state: 'off', site: current.site, error: 'Не удалось связаться с расширением. Откройте панель снова.' })
}

async function refresh() {
  if (pending || refreshing) return
  const version = sequence
  refreshing = true
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'dem-web-status' })
    if (version === sequence && !pending) render(reply)
  } catch {
    if (version === sequence && !pending) renderError()
  } finally {
    refreshing = false
  }
}

async function action(message) {
  const version = ++sequence
  pending = true
  try {
    const reply = await chrome.runtime.sendMessage(message)
    if (version === sequence) render(reply)
  } catch {
    if (version === sequence) renderError()
  } finally {
    if (version === sequence) pending = false
  }
}

pairing.addEventListener('submit', event => {
  event.preventDefault()
  if (current.state !== 'off') return
  const code = codeInput.value.trim()
  codeInput.value = ''
  render({ ...current, state: 'connecting', error: '' })
  return action({ type: 'dem-web-connect', code, tabId: current.tabId, windowId: current.windowId, site: current.site })
})
disconnectButton.addEventListener('click', () => {
  disconnectButton.disabled = true
  return action({ type: 'dem-web-disconnect' })
})

void refresh()
setInterval(refresh, 1000)

'use strict'
// The pairing secret is copied by the main process. It never becomes a
// renderer variable, DOM attribute, chat message or history entry.
const browserPanel = (() => {
  let awaitingTab = false
  function reflect(status, pair = false) {
    const panel = $('#webPanel')
    const connected = status.state === 'connected'
    const waiting = status.state === 'waiting'
    $('#webSearch').disabled = waiting || busy || running || submitting || importing
    $('#web').classList.toggle('active', connected)
    $('#web').title = connected ? 'Подключено · ' + status.site : 'Открытие сайтов и работа с вкладкой'
    panel.classList.toggle('connected', connected)
    $('#webState').textContent = connected ? 'Подключено · ' + status.site :
      waiting ? 'Ожидаю подключения вкладки…' : 'Вкладка не подключена'
    $('#webSetup').hidden = connected
    $('#webCopy').hidden = connected
    $('#webStop').hidden = !connected && !waiting
    $('#webDone').hidden = !connected
    $('#webOnline').hidden = !connected
    if (pair) {
      awaitingTab = true
      $('#webFeedback').textContent = ''
      if (!panel.open) panel.showModal()
    } else if (connected) {
      $('#webFeedback').textContent = ''
      if (awaitingTab && panel.open) panel.close()
      awaitingTab = false
    } else if (!waiting && awaitingTab) {
      awaitingTab = false
      if (panel.open) panel.close()
    }
  }
  function init() {
    const panel = $('#webPanel')
    const action = async name => {
      const feedback = $('#webFeedback')
      feedback.textContent = ''
      try {
        const value = await dem.webControl({ action:name })
        if (name === 'install') {
          $('#webFolder').textContent = value.folder
          $('#webFolder').hidden = false
        } else {
          reflect(value)
          if (name === 'copy') feedback.textContent = 'Код скопирован. Откройте расширение DEM на нужной вкладке.'
        }
      } catch (e) { feedback.textContent = e.message }
    }
    function close() {
      if (awaitingTab) action('stop')
      panel.close()
    }
    click('#web', () => {
      if (locked()) return
      panel.showModal()
      return action('status')
    })
    click('#webInstall', () => action('install'))
    function prepareSearch() {
      if (awaitingTab || $('#webSearch').disabled || locked()) return
      const draft = input.value
      if (panel.open) panel.close()
      prefill(/^\/search(?:\s|$)/i.test(draft) ? draft : '/search ' + draft)
    }
    click('#webSearch', prepareSearch)
    click('#welcome-search', prepareSearch)
    click('#webCopy', () => action('copy'))
    click('#webStop', () => action('stop'))
    click('#webClose', close)
    click('#webDone', close)
    panel.oncancel = event => { event.preventDefault(); close() }
  }
  return { init, reflect }
})()

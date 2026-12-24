'use strict'
const { createBrowser } = require('./web-browser')
const { runWeb } = require('./web-agent')
const { containsSecret } = require('./alice-prompts')

const free = {id:'alice-free',type:'alice-free',name:'Алиса AI · бесплатно',
  url:'https://alice.yandex.ru',models:['alice-free']}

function createWebSession({ WebContentsView, session, accounts, ask, emit, search, askAlice }) {
  const browser = createBrowser({ WebContentsView, session })
  let active
  function stop() {
    active?.abort()
    browser.stop()
  }
  async function freeChat(_profile, messages, signal) {
    const prompt = messages.map(m => m.content).join('\n\n')
    if (containsSecret(prompt)) throw Error('В тексте есть возможные секретные данные. Передача Алисе отменена.')
    signal.throwIfAborted()
    return {content:await askAlice(prompt,signal)}
  }
  async function run(input, parentSignal) {
    if (active) throw Error('Браузер занят')
    const useFree = input.profile === free.id && input.model === free.id
    if (useFree && containsSecret(input.text)) throw Error('Уберите возможные секретные данные перед отправкой.')
    active = new AbortController()
    const signal = AbortSignal.any([parentSignal, active.signal, AbortSignal.timeout(600000)])
    const browsing = !input.intent?.autoSearch
    if (browsing) browser.setIdle(false)
    const cancel = () => { if (browsing) browser.stop() }
    signal.addEventListener('abort',cancel,{once:true})
    try {
      signal.throwIfAborted()
      return await runWeb({
        accounts:useFree ? {visible:()=>[free],active:async()=>free} : accounts,
        modelChat:useFree ? freeChat : undefined, ask, browser, search, progress:emit,
      }, input, signal)
    } catch (e) {
      if (signal.aborted)
        throw Error(signal.reason?.name === 'TimeoutError' ? 'Истекло время работы с браузером' : 'Остановлено')
      throw e
    } finally {
      signal.removeEventListener('abort',cancel)
      if (browsing) browser.setIdle(true)
      active = null
    }
  }
  return { run, stop }
}
module.exports = { createWebSession }

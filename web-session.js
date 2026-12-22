'use strict'
const { createBridge } = require('./web-bridge')
const { exportExtension } = require('./web-install')
const { runWeb } = require('./web-agent')

function createWebSession({ dir, accounts, ask, shell, clipboard, emit }) {
  let code, starting, wait, active, connected = false, copied = false
  function state() {
    const current = bridge.status()
    return current.state === 'connected'
      ? { state:'connected', site:new URL(current.url).origin }
      : { state:current.state }
  }
  function clearCode() {
    if (!code) return
    try {
      if (copied && clipboard.readText() === code) clipboard.clear()
    } catch { /* Do not retain a code if the OS clipboard is unavailable. */ }
    copied = false
    code = null
  }
  const bridge = createBridge({ onChange(status) {
    if (connected && status.state === 'off')
      active?.abort(Error('Вкладка отключена. Проверьте результат последнего действия в браузере.'))
    connected = status.state === 'connected'
    if (status.state !== 'waiting') clearCode()
    if (wait && status.state !== 'waiting') wait(status.state === 'connected')
    emit({ web:state() })
  } })
  async function start() {
    if (starting) return starting
    starting = bridge.start().then(value => {
      if (bridge.status().state === 'waiting') code = value
    }).finally(() => { starting = null })
    return starting
  }
  async function connect(signal, fresh) {
    if (fresh || bridge.status().state === 'off') await start()
    signal.throwIfAborted()
    if (bridge.status().state === 'connected') return
    if (bridge.status().state !== 'waiting') throw Error('Подключение отменено')
    await new Promise((resolve, reject) => {
      const cancel = () => { bridge.stop(); finish(false) }
      function finish(ok) {
        if (wait !== finish) return
        wait = null
        signal.removeEventListener('abort', cancel)
        if (ok) resolve()
        else reject(Error('Вкладка не подключена. Получите новый код через «Браузер».'))
      }
      wait = finish
      signal.addEventListener('abort', cancel, { once:true })
      emit({ web:state(), pairWeb:true, status:'Подключите нужную вкладку через расширение DEM…' })
    })
  }
  function stop() {
    active?.abort()
    bridge.stop()
    clearCode()
  }
  async function control({ action }) {
    if (action === 'status') return state()
    if (action === 'stop') { stop(); return state() }
    if (action === 'install') {
      const folder = await exportExtension(dir)
      const error = await shell.openPath(folder)
      if (error) throw Error('Не удалось показать папку расширения. Путь — ' + folder)
      return { folder }
    }
    if (action === 'copy') {
      if (active && !wait) throw Error('Сначала завершите задание браузера')
      if (!code || bridge.status().state !== 'waiting') await start()
      if (!code) throw Error('Повторите подключение')
      clipboard.writeText(code)
      copied = true
      return state()
    }
    throw Error('Неизвестное действие браузера')
  }
  async function run(input, parentSignal) {
    active = new AbortController()
    const signal = AbortSignal.any([parentSignal, active.signal, AbortSignal.timeout(600000)])
    const cancel = () => bridge.stop()
    signal.addEventListener('abort', cancel, { once:true })
    try {
      return await runWeb({ accounts, ask, bridge, connect, progress:emit,
        open: async url => {
          // Switching tabs can revoke the previous binding before the OS
          // resolves openExternal. Detach it first without aborting this job.
          connected = false
          bridge.stop()
          try { await shell.openExternal(url) }
          catch { throw Error('Не удалось открыть браузер по умолчанию') }
        },
      }, input, signal)
    } catch (e) {
      if (signal.aborted) {
        if (signal.reason?.name === 'Error') throw signal.reason
        throw Error(signal.reason?.name === 'TimeoutError' ? 'Истекло время работы с браузером' : 'Остановлено')
      }
      throw e
    } finally {
      signal.removeEventListener('abort', cancel)
      active = null
    }
  }
  return { run, control, stop }
}
module.exports = { createWebSession }

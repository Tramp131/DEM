'use strict'
// Полоса обновления в правом нижнем углу. Показывается, только если есть что сказать.
const box = document.getElementById('updater')
function row(text, ...nodes) {
  box.replaceChildren(Object.assign(document.createElement('span'), { textContent: text }), ...nodes)
  box.hidden = false
}
function button(label, fn) {
  const b = Object.assign(document.createElement('button'), { textContent: label, type: 'button' })
  b.onclick = fn
  return b
}
function renderUpdater(s) {
  if (!s || s.state === 'none' || s.state === 'busy') return (box.hidden = true)
  if (s.state === 'ready')
    return row('Обновление ' + s.version + ' установлено.', button('Перезапустить', () => dem.updateRestart().catch((e) => row(e.message, button('Закрыть', () => (box.hidden = true))))), button('Позже', () => (box.hidden = true)))
  if (s.state === 'installer')
    return row(s.message + '. Скачайте установщик из релиза на GitHub.', button('Закрыть', () => (box.hidden = true)))
  if (s.state === 'auth') {
    const input = Object.assign(document.createElement('input'), { type: 'password', placeholder: 'Токен GitHub (чтение)', autocomplete: 'off' })
    return row(s.message, input, button('Сохранить', () => dem.updateToken(input.value).then(renderUpdater).catch((e) => row(e.message, button('Закрыть', () => (box.hidden = true))))), button('Позже', () => (box.hidden = true)))
  }
  // Ошибки сети не показываем: повторим проверку через несколько часов.
  box.hidden = true
}
dem.onUpdater(renderUpdater)
dem.updateState().then(renderUpdater).catch(() => {})

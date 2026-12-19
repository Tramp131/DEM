'use strict'
const get = (id) => document.getElementById(id)
reviewCommand.load(({ server, cwd, command, purpose, source, outputLimit }) => {
  get('question').textContent = server
    ? 'Выполнить скрипт и отправить вывод?'
    : 'Выполнить команду?'
  if (server && purpose) {
    get('purpose').textContent = source + ' · ' + purpose
    get('purpose').hidden = false
  }
  get('origin').textContent = server
    ? 'Получатель · ' + server
    : 'Ручной ввод · Вывод останется в терминале'
  get('directory').textContent = 'Папка · ' + cwd
  get('payload').textContent = command
  get('warning').textContent =
    'Скрипт работает с вашими правами и может менять файлы и передавать данные по сети.' +
    (server
      ? ' Разрешение действует один раз. DEM автоматически отправит модели код завершения и до ' +
        outputLimit.toLocaleString('ru-RU') +
        ' символов вывода, включая ошибки.'
      : '')
  get('deny').textContent = 'Отклонить'
  get('accept').textContent = server
    ? 'Выполнить и отправить'
    : 'Выполнить один раз'
  get('deny').focus()
  get('accept').disabled = false
})
get('accept').onclick = () => reviewCommand.choose(true)
get('deny').onclick = () => reviewCommand.choose(false)
document.onkeydown = (e) => {
  if (e.key === 'Escape') reviewCommand.choose(false)
}

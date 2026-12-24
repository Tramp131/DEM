'use strict'
const get = (id) => document.getElementById(id)
reviewCommand.load(({ server, cwd, command, purpose, source, outputLimit, web, site }) => {
  if (web) {
    const labels = {
      open: ['Открыть страницу?', 'Открыть в фоне', 'Проверьте адрес. DEM откроет сайт во временном сеансе Chromium без доступа к вашим вкладкам.'],
      share: ['Передать данные страницы модели?', 'Передать один раз', 'Проверьте содержимое ниже. В видимом тексте могут быть личные сведения. Разрешение действует только на этот запрос.'],
      click: ['Разрешить нажатие на странице?', 'Нажать один раз', 'Проверьте элемент и сайт. Сайт определяет действие кнопки. Нажатие может изменить данные.'],
    }[web]
    if (!labels) return
    get('section').textContent = 'DEM   /   БРАУЗЕР'
    get('question').textContent = labels[0]
    get('origin').textContent = 'Сайт · ' + site
    get('directory').textContent = server ? 'Получатель · ' + server : purpose
    if (server) {
      get('purpose').textContent = purpose
      get('purpose').hidden = false
    }
    get('payload').textContent = command
    get('warning').textContent = labels[2]
    get('accept').textContent = labels[1]
    get('deny').focus()
    get('accept').disabled = false
    return
  }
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

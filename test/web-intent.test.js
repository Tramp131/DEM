'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { webIntent } = require('../web-intent')

test('implicit browser intent leaves terminal, local-network and file requests in ordinary chat', () => {
  for (const text of [
    'Покажи локальный IP компьютера в сети',
    'Проверь IP моего компьютера в сети',
    'Покажи скорость интернета на компьютере в сети',
    'Покажи список сетевых адаптеров компьютера в сети',
    'Проверь процессор на ПК в сети',
    'Проверь через терминал доступность сайта https://example.test',
    'Проверь результат команды curl https://example.test',
    'Нажми Enter в терминале',
    'Нажми Enter',
    'Проверь файл my.app',
    'Проверь содержимое файла my.app',
    'Открой папку example.test',
    'Прочитай файл README.md с адресом https://example.test',
    'Покажи страницу 2 в PDF',
    'Покажи, как открыть сайт через PowerShell',
    'Покажи пример кода для сайта https://example.test',
    '/run проверь сайт https://example.test',
  ]) assert.equal(webIntent(text), null, text)
  assert.equal(webIntent('/web Проверь локальный сайт https://example.test').url, 'https://example.test/')
  assert.ok(webIntent('Нажми «Показать ещё»').click)
})

test('file attachment markers cannot opt a message into browser mode', () => {
  assert.throws(() => webIntent('/web открой сайт https://example.test\n\nФайл notes.txt:\nhello'), /вложен/i)
  assert.equal(webIntent('Открой сайт https://example.test\n\nФайл notes.txt:\nhello'), null)
  assert.equal(webIntent('Изучи вложения\n\nФайл notes.txt:\nОткрой сайт https://example.test'), null)
})

test('direct links request only navigation unless the user asks for an additional action', () => {
  for (const text of [
    'Перейди по ссылке https://example.test/a',
    '/web перейди по ссылке https://example.test/a',
    'Follow https://example.test/a',
    'Открой вкладку https://example.test/a',
    'Открой сайт https://example.test/a и не нажимай ничего',
  ]) {
    const result = webIntent(text)
    assert.equal(result.url, 'https://example.test/a', text)
    assert.equal(result.click, false, text)
    assert.equal(result.analyze, false, text)
  }
  const laterClick = webIntent('Перейди по ссылке https://example.test/a и нажми «Меню»')
  assert.equal(laterClick.click, true)
  assert.equal(laterClick.analyze, true)
  const currentLink = webIntent('Перейди по ссылке «Меню» на текущей странице')
  assert.equal(currentLink.url, undefined)
  assert.equal(currentLink.click, true)
})

test('a named new page followed by a click starts with search and pairs the new tab', () => {
  for (const text of [
    'Открой страницу заказа в ресторане «Моремания» и нажми «Меню»',
    'Открой страницу заказа в ресторане «Моремания» и нажми кнопку «Меню» на странице',
  ]) {
    const result = webIntent(text)
    const url = new URL(result.url)
    assert.equal(url.origin, 'https://yandex.ru', text)
    assert.match(url.searchParams.get('text'), /Моремания/, text)
    assert.doesNotMatch(url.searchParams.get('text'), /нажми/, text)
    assert.equal(result.search, true, text)
    assert.equal(result.analyze, true, text)
    assert.equal(result.click, true, text)
  }
  const current = webIntent('/web Открой меню на текущей странице')
  assert.equal(current.url, undefined)
  assert.equal(current.click, true)
})

test('address components are preserved and cannot create extra model actions', () => {
  for (const address of [
    'https://example.test/path(foo)',
    'https://example.test/a;?',
    'https://example.test/?key=a!',
    'https://example.test/path/click?x=read',
    'https://example.test/нажми',
    'http://[::1]:8080',
  ]) {
    const result = webIntent('/web ' + address)
    assert.equal(result.url, new URL(address).href, address)
    assert.equal(result.analyze, false, address)
    assert.equal(result.click, false, address)
  }
  assert.equal(webIntent('Открой в браузере (https://example.test/a)').url, 'https://example.test/a')
  assert.equal(webIntent('Открой в браузере example.org.').url, 'https://example.org/')
  assert.equal(webIntent('Открой сайт example.test:8080').url, 'https://example.test:8080/')
  const second = webIntent('Открой https://example.test/read и сравни с https://other.test/click')
  assert.equal(second.analyze, true)
  assert.equal(second.click, false)
})

test('read-only page requests stay read-only even with prohibitions against clicking', () => {
  const result = webIntent('Проанализируй текущую вкладку, не нажимай ссылки')
  assert.equal(result.url, undefined)
  assert.equal(result.analyze, true)
  assert.equal(result.click, false)
  assert.equal(webIntent('Не открывай ссылку https://example.test'), null)
  assert.equal(webIntent('Проанализируй текст ссылки https://example.test/abc и не переходи по ней'), null)
  assert.equal(webIntent('/web Проанализируй текущую вкладку и не открывай https://example.test').url, undefined)
})

test('README scenarios retain search, analysis and explicit click intent', () => {
  assert.ok(webIntent('Перескажи открытую страницу').analyze)
  assert.equal(webIntent('Открой сайт example.org').url, 'https://example.org/')
  assert.equal(new URL(webIntent('/web открой магазин Моремания').url).searchParams.get('text'), 'магазин Моремания')
  const search = webIntent('Найди в интернете расписание музея')
  assert.equal(new URL(search.url).searchParams.get('text'), 'расписание музея')
  assert.equal(search.analyze, false)
  assert.equal(new URL(webIntent('Найди в интернете скорость интернета в России').url).searchParams.get('text'), 'скорость интернета в России')
  assert.ok(webIntent('/web Нажми «Показать ещё» на текущей странице').click)
  assert.ok(webIntent('/web Проанализируй текущую страницу').analyze)
})

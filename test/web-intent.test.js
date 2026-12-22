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
  assert.equal(search.analyze, true)
  assert.equal(search.autoSearch, true)
  assert.equal(new URL(webIntent('Найди в интернете скорость интернета в России').url).searchParams.get('text'), 'скорость интернета в России')
  assert.ok(webIntent('/web Нажми «Показать ещё» на текущей странице').click)
  assert.ok(webIntent('/web Проанализируй текущую страницу').analyze)
})


test('public search directly selects Yandex results for analysis and preserves the typed query', () => {
  const cases = [
    ['Найди в Яндексе расписание музея', 'расписание музея'],
    ['Поищи салоны красоты в интернете', 'салоны красоты'],
    ['Найди ближайший салон красоты', 'ближайший салон красоты'],
    ['/web найди хорошие рестораны', 'хорошие рестораны'],
    ['/search ближайший салон красоты', 'ближайший салон красоты'],
    ['/search найди в Яндексе расписание музея', 'расписание музея'],
    ['в Яндексе найди ближайший салон красоты', 'ближайший салон красоты'],
    ['на открытой вкладки найди ближайший салн красоты', 'ближайший салн красоты'],
    ['На открытой вкладке найди ближайший салон красоты', 'ближайший салон красоты'],
    ['Поищи в интернете прогноз погоды и расскажи о нем', 'прогноз погоды'],
    ['Найди расписание музея в Яндексе и не нажимай ссылки', 'расписание музея'],
    ['Найди в Яндексе салон красоты, а не на этой странице', 'салон красоты'],
    ['Найди в Яндексе лучшие цены MacBook на example.org', 'лучшие цены MacBook на example.org'],
    ['/search цены MacBook на example.org', 'цены MacBook на example.org'],
    ['/web найди официальную документацию на example.org', 'официальную документацию на example.org'],
  ]
  for (const [text, query] of cases) {
    const result = webIntent(text)
    assert.ok(result, text)
    assert.equal(result.url, 'https://yandex.ru/search/?text=' + encodeURIComponent(query), text)
    assert.equal(result.search, true, text)
    assert.equal(result.autoSearch, true, text)
    assert.equal(result.analyze, true, text)
    assert.equal(result.click, false, text)
  }
})

test('search inside the current page or text still analyzes the connected tab', () => {
  for (const text of [
    'Найди на странице слово', 'Найди в тексте ошибки', 'Найди в этой вкладке ближайший салон красоты',
    'на открытой странице найди слово', 'на открытой вкладке найди слово',
    'Проанализируй вкладку', '/web найди на текущей странице цену',
    'Найди на странице строку example.test',
  ]) {
    const result = webIntent(text)
    assert.ok(result, text)
    assert.equal(result.url, undefined, text)
    assert.equal(result.search, false, text)
    assert.equal(result.autoSearch, undefined, text)
    assert.equal(result.analyze, true, text)
    assert.equal(result.click, false, text)
  }
})

test('unclear or private searches must not be sent to a public search engine', () => {
  for (const text of [
    'Найди ошибку', 'Найди решение', 'Найди в моем чате ответ на вопрос',
    'Найди ближайшую салфетку', 'Найди ближайший пункт меню', 'Найди расписание моей работы',
    'Найди ближайший файл на компьютере', 'Найди ближайший пароль от сайта',
    'Поищи локальный адрес компьютера',
    'На открытой вкладке найди пароль от сайта',
    'Не ищи в интернете ближайший салон красоты', 'Проанализируй ближайший салон красоты в Яндексе',
    'Найди ближайший салон красоты, но не ищи в интернете',
  ]) assert.equal(webIntent(text), null, text)
  for (const text of [
    'Найди пароль от Wi-Fi в Яндексе', '/web найди пароль от сайта',
    'Найди мои файлы в интернете', 'Найди в интернете ошибку в моем коде',
    'Найди в Яндексе логин и пароль от Wi-Fi', 'Найди сетевые настройки в интернете',
    'Найди в Яндексе мой номер телефона +7 999 111-22-33',
    '/web найди мой домашний адрес', '/search номер паспорта 1234 567890',
    'Найди в интернете мой email x@example.org', '/search ghp_0123456789abcdefghijk',
    'Найди в Яндексе мой API токен', 'Найди в Яндексе салон, но не ищи в интернете',
    '/search мой локальный IP', '/search пароль от Wi-Fi', '/search не ищи в интернете',
    '/search найди в этой вкладке цену', '/search нажми кнопку', '/search проанализируй вкладку',
    '/search найди кафе и нажми первую ссылку', '/search https://example.test/a', '/search']) {
    assert.throws(() => webIntent(text), /поиск/i, text)
  }
  assert.throws(() => webIntent('/search javascript:alert(1)'), /HTTP/)
  assert.throws(() => webIntent('/search фото\n\nФайл notes.txt:\nhello'), /вложен/i)
})

test('clicks and navigation never silently switch to automatic search', () => {
  for (const text of [
    'Открой сайт ресторана', 'Открой сайт https://example.test/a',
    '/web https://example.test/menu', 'Найди в Яндексе салон красоты и нажми первую ссылку',
    '/web найди ближайший салон красоты и кликни по результату',
  ]) assert.equal(webIntent(text)?.autoSearch, undefined, text)
  const mixed = webIntent('Найди в Яндексе салон красоты и нажми первую ссылку')
  assert.ok(mixed.click)
  assert.equal(new URL(mixed.url).searchParams.get('text'), 'салон красоты')
})


test('explicit Yandex search rejects links with private URL components instead of opening or searching them', () => {
  for (const text of [
    'Найди в Яндексе цены на https://example.org/private',
    'Найди в Яндексе цены на example.org/private',
    'Найди в Яндексе цены на shop.xyz/private',
    'Найди в Яндексе цены на example.org и other.test/?session=123',
    '/web найди в интернете цены на example.test/#private',
    '/search цены на example.org?sid=123',
  ]) assert.throws(() => webIntent(text), /поиск/i, text)
  assert.equal(webIntent('Открой https://example.org/private').url, 'https://example.org/private')
})

test('common requests to compare nearby places are searches, not requests to click', () => {
  for (const [command,query] of [
    ['Найди мне ближайший салон красоты','ближайший салон красоты'],
    ['Найди салон красоты рядом со мной','салон красоты рядом со мной'],
    ['Поиск в Яндексе: Эрмитаж','Эрмитаж'],
    ['В Яндекс найди ближайшую аптеку','ближайшую аптеку'],
    ['Найди в Яндексе салоны в Казани и выбери ближайший','салоны в Казани'],
    ['Поищи через Яндекс кафе, сравни цены','кафе'],
    ['Найди в Яндексе салон и не открывай ссылки','салон'],
  ]) {
    const intent=webIntent(command)
    assert.equal(intent?.autoSearch,true,command)
    assert.equal(new URL(intent.url).searchParams.get('text'),query,command)
  }
  assert.equal(webIntent('Выбери вариант решения'),null)
  assert.ok(webIntent('/web выбери пункт «Доставка» на странице').click)
})

test('distance-sensitive place requests keep their own analysis mode', () => {
  for (const text of [
    'Найди ближайший салон красоты', 'на открытой вкладки найди ближайший салн красоты',
    'Найди салон красоты рядом со мной', 'Найди в Яндексе салоны в Казани и выбери ближайший',
    '/search ближайшая аптека к метро Сокол',
  ]) assert.equal(webIntent(text).nearest, true, text)
  for (const text of [
    'Найди в Яндексе салоны у метро и сравни цены', '/search ближайший праздник',
    'Найди в Яндексе рестораны рядом с Эрмитажем и сравни отзывы',
  ]) assert.ok(!webIntent(text).nearest, text)
})

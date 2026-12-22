const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readSearchResults } = require('../search-dom');

// Model the small DOM boundary in Node. Every snapshot runs the serialized
// reader in its own world, without access to module scope or previous results.
function page(url = 'https://yandex.ru/search/?text=рестораны') {
  const elements = [];
  const texts = [];
  const document = { URL: url, baseURI: url, title: 'Рестораны — Яндекс', readyState: 'complete' };
  function element(tag, text = '', attrs = {}, parent = document.body) {
    const el = {
      tagName: tag.toUpperCase(), parentElement: parent, ownerDocument: document,
      isConnected: true, hidden: false, isContentEditable: false, style: {},
      getAttribute: name => Object.hasOwn(attrs, name) ? attrs[name] : null,
      hasAttribute: name => Object.hasOwn(attrs, name),
      getClientRects: () => [{ width: 100, height: 20 }],
      contains(node) { for (; node; node = node.parentElement) if (node === this) return true; return false; },
      matches(selector) {
        return selector.split(',').some(part => {
          const parsed = part.trim().match(/^([a-z][a-z0-9]*)?(?:([.#])([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/i);
          if (!parsed) throw new Error('Unsupported test selector: ' + part);
          const [, name, kind, value, attr, expected] = parsed;
          return (!name || name.toUpperCase() === this.tagName) &&
            (!kind || (kind === '#' ? attrs.id === value : (attrs.class || '').split(/\s+/).includes(value))) &&
            (!attr || Object.hasOwn(attrs, attr) && (expected === undefined || attrs[attr] === expected));
        });
      },
      querySelectorAll(selector) { return elements.filter(node => node !== this && this.contains(node) && node.matches(selector)); },
      closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
    };
    elements.push(el);
    if (text) texts.push({ nodeValue: text, parentElement: el });
    // These aggregated properties could include editables and private regions.
    Object.defineProperty(el, 'innerText', { get() { throw Error('Read only filtered text nodes'); } });
    Object.defineProperty(el, 'textContent', { get() { throw Error('Read only filtered text nodes'); } });
    return el;
  }
  document.documentElement = element('html');
  document.body = element('body', '', {}, document.documentElement);
  document.querySelectorAll = selector => elements.filter(node => node.matches(selector));
  document.contains = node => node.isConnected && document.documentElement.contains(node);
  document.createTreeWalker = root => {
    const nodes = texts.filter(node => root.contains(node.parentElement));
    let index = 0;
    return { nextNode: () => nodes[index++] || null };
  };
  function run() {
    const context = { document, location: { href: document.URL }, URL, NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', ...el.style }) };
    return JSON.parse(JSON.stringify(vm.runInNewContext(`(${readSearchResults.toString()})()`, context)));
  }
  return { document, element, run };
}

function result(p, parent, title, href, snippet) {
  const card = p.element('li', '', { class: 'serp-item' }, parent);
  const a = p.element('a', '', { href }, card);
  p.element('h2', title, {}, a);
  p.element('p', snippet, { class: 'OrganicTextContentSpan' }, card);
  return card;
}

test('reads organic results, address, price and the text of local result cards', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  p.element('header', 'Имя владельца аккаунта');
  result(p, root, 'Моремания', 'https://example.org/menu?utm_source=yandex&token=secret#draft', 'Креветки — 590 ₽');
  const maps = p.element('li', '', { class: 'serp-item' }, root);
  p.element('div', 'Москва, Лесная улица, 9', {}, maps);
  p.element('div', 'Средний чек 1200 ₽', {}, maps);
  assert.deepEqual(p.run(), { state: 'ready', title: 'Рестораны — Яндекс',
    text: 'Моремания\nКреветки — 590 ₽\nМосква, Лесная улица, 9\nСредний чек 1200 ₽',
    results: [{ title: 'Моремания', url: 'https://example.org/menu', snippet: 'Креветки — 590 ₽' }] });
});

test('works with an alternative search root and a data-cid result', () => {
  const p = page();
  const root = p.element('main', '', { role: 'main' });
  p.element('div', 'Outside result — private recommendation', {}, root);
  p.element('li', 'Outside result — account shortcut', {}, root);
  const card = p.element('article', '', { 'data-cid': '1' }, root);
  const heading = p.element('h3', '', {}, card);
  p.element('a', 'Карты', { href: '/maps/org/example/123/' }, heading);
  p.element('p', 'улица Пушкина, 7', {}, card);
  const snap = p.run();
  assert.equal(snap.state, 'ready');
  assert.equal(snap.text, 'Карты\nулица Пушкина, 7');
  assert.deepEqual(snap.results, [{ title: 'Карты', url: 'https://yandex.ru/maps/org/example/123/', snippet: 'улица Пушкина, 7' }]);
});

test('never includes hidden, editable, account, navigation or frame content', () => {
  const p = page();
  const root = p.element('div', '', { id: 'search-results' });
  const card = result(p, root, 'Публичный результат', 'https://example.org', 'Описание');
  const hidden = p.element('div', 'PRIVATE', {}, card);
  hidden.style.display = 'none';
  p.element('p', 'PRIVATE', {}, hidden);
  const clipped = p.element('span', 'PRIVATE', {}, card);
  clipped.style.clip = 'rect(0px, 0px, 0px, 0px)';
  for (const [tag, attrs] of [
    ['div', { 'aria-hidden': 'true' }], ['div', { inert: '' }], ['textarea', {}],
    ['input', { value: 'PRIVATE' }], ['div', { contenteditable: '' }], ['div', { role: 'textbox' }],
    ['iframe', {}], ['nav', {}], ['form', {}], ['div', { class: 'UserID' }],
    ['div', { class: 'HeaderUser' }], ['div', { role: 'menu' }], ['div', { class: 'visually-hidden' }],
    ['div', { class: 'PersonalData' }], ['div', { 'data-private': '' }]
  ]) {
    const region = p.element(tag, 'PRIVATE', attrs, card);
    p.element('a', 'PRIVATE', { href: 'https://example.org/private' }, region);
  }
  assert.equal(p.run().text, 'Публичный результат\nОписание');
  assert.equal(p.run().results[0].snippet, 'Описание');
});

test('rejects credentials, non-web and private destinations while removing opaque parameters', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  for (const href of [
    'javascript:alert(1)', 'data:text/html,test', 'file:///private', 'https://user:pass@example.org/',
    'https://localhost/a', 'http://127.0.0.1/a', 'http://[::1]/a', 'https://example.local/',
    'https://yandex.ru/clck/jsredir?url=https://example.org', 'https://passport.yandex.ru/',
    'https://yabs.yandex.ru/count/opaque-tracking-data', 'https://yandex.ru/redirect?url=https://example.org',
    'https://example.org/a%0d%0aevil'
  ]) result(p, root, 'Посторонняя ссылка', href, 'Описание');
  result(p, root, 'Открытый сайт', 'https://example.org/catalog?key=private&sid=secret&foo=opaque#secret', 'Каталог');
  assert.deepEqual(p.run().results, [{ title: 'Открытый сайт', url: 'https://example.org/catalog', snippet: 'Каталог' }]);
});

test('reports a captcha without returning any result data', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  result(p, root, 'Old result', 'https://example.org', 'Old result');
  p.element('div', 'Подтвердите, что вы не робот', { class: 'CheckboxCaptcha' });
  assert.deepEqual(p.run(), { state: 'captcha' });
  assert.deepEqual(page('https://yandex.ru/showcaptcha?secret=1').run(), { state: 'captcha' });
});

test('returns empty only on an explicit result-empty marker', () => {
  const p = page();
  const root = p.element('main', 'Loading…');
  assert.deepEqual(p.run(), { state: 'waiting' });
  p.element('div', 'По запросу ничего не нашлось', { class: 'EmptySearchResults' }, root);
  assert.deepEqual(p.run(), { state: 'empty' });
});

test('never reads body-only or non-search page content', () => {
  const p = page();
  p.element('p', 'Private page content');
  assert.deepEqual(p.run(), { state: 'waiting' });
  const foreign = page('https://else.test/search/');
  result(foreign, foreign.element('div', '', { id: 'search-result' }), 'Private', 'https://example.org', 'Private');
  assert.deepEqual(foreign.run(), { state: 'waiting' });
});

test('limits title, text, count and link lengths and deduplicates results', () => {
  const p = page();
  p.document.title = 'Я'.repeat(250);
  const root = p.element('div', '', { id: 'search-result' });
  result(p, root, 'Несовместимо', 'https://example.org/' + 'a'.repeat(2048), 'Слишком длинный URL');
  for (let i = 0; i < 15; i++) result(p, root, `${i} ${'З'.repeat(250)}`, `https://example.org/${i}`, 'Т'.repeat(1500));
  const snap = p.run();
  assert.equal(snap.title.length, 200);
  assert.equal(snap.text.length, 12000);
  assert.equal(snap.results.length, 10);
  for (const item of snap.results) {
    assert.equal(item.title.length, 200);
    assert.equal(item.snippet.length, 1000);
    assert.ok(item.url.length <= 2048);
  }
  const repeated = page();
  const secondRoot = repeated.element('div', '', { id: 'search-result' });
  result(repeated, secondRoot, 'Первый', 'https://example.org/a?tracking=1', 'Описание');
  result(repeated, secondRoot, 'Дубликат', 'https://example.org/a?tracking=2', 'Описание');
  assert.equal(repeated.run().results.length, 1);
});

test('excludes explicitly promoted cards before the text budget without removing organic promo subjects or maps', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  for (let i = 0; i < 15; i++) {
    const card = result(p, root, 'Рекламный салон', 'https://advert.org', 'Р'.repeat(1000));
    p.element('span', 'Промо', {}, card);
    p.element('div', '+7 (999) ***-**-**', {}, card);
  }
  result(p, root, 'Промо акции салонов', 'https://organic.org', 'Как устроены промо акции');
  const map = p.element('div', '', { class: 'GeoSearch' }, root);
  p.element('div', 'Салон на Лесной, 5', {}, map);
  const snap = p.run();
  assert.equal(snap.text, 'Промо акции салонов\nКак устроены промо акции\nСалон на Лесной, 5');
  assert.deepEqual(snap.results.map(item => item.url), ['https://organic.org/']);
});

test('deduplicates matching card text before spending the context budget', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  for (let i = 0; i < 20; i++) result(p, root, 'Салон А', 'https://salon.org/?tracking=' + i, 'Лесная, 5');
  result(p, root, 'Салон Б', 'https://other.org', 'Мира, 2');
  assert.equal(p.run().text, 'Салон А\nЛесная, 5\nСалон Б\nМира, 2');
  assert.equal(p.run().results.length, 2);
});

test('tries alternate title links after a rejected tracking title without substituting unrelated links', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  const card = result(p, root, 'Салон А', 'https://yandex.ru/clck/jsredir?url=https://salon.org', 'Лесная, 5');
  p.element('a', 'Отзывы', { href: 'https://reviews.org/a' }, card);
  const direct = p.element('a', '', { href: 'https://salon.org' }, card);
  p.element('h3', 'Салон А', {}, direct);
  assert.deepEqual(p.run().results.map(item => item.url), ['https://salon.org/']);
});

test('recovers a direct link only when its visible URL identifies the blocked title destination', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  const card = result(p, root, 'Салон А', 'https://yandex.ru/clck/jsredir?opaque=1', 'Лесная, 5');
  p.element('span', 'salon.org/catalog', { class: 'Organic-Path' }, card);
  p.element('a', 'Отзывы', { href: 'https://reviews.org/a' }, card);
  p.element('a', 'ВКонтакте', { href: 'https://vk.com/salon' }, card);
  p.element('a', 'Официальный сайт', { href: 'https://salon.org/catalog?tracking=1' }, card);
  assert.deepEqual(p.run().results.map(item => item.url), ['https://salon.org/catalog']);
  const other = result(p, root, 'Салон Б', 'https://yandex.ru/clck/jsredir?opaque=2', 'Мира, 2');
  p.element('a', 'Отзывы', { href: 'https://reviews.org/b' }, other);
  p.element('a', 'Салон В', { href: 'https://different.org' }, other);
  assert.equal(p.run().results.length, 1);
});

test('a promoted nested map card does not hide other public places', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  const map = p.element('div', '', { class: 'GeoSearch' }, root);
  const ad = p.element('div', '', { class: 'BusinessCard' }, map);
  p.element('span', 'Промо', {}, ad);
  p.element('p', 'Реклама салона', {}, ad);
  const organic = p.element('div', '', { class: 'BusinessCard' }, map);
  p.element('p', 'Салон на Лесной, 5', {}, organic);
  assert.equal(p.run().text, 'Салон на Лесной, 5');
});

test('keeps organic cards with a hidden promo marker or a promo title', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  const organic = result(p, root, 'Промо', 'https://organic.org', 'Публичный материал');
  const hidden = p.element('span', 'Промо', {}, organic);
  hidden.style.display = 'none';
  assert.equal(p.run().results.length, 1);
  assert.equal(p.run().text, 'Промо\nПубличный материал');
});

test('never substitutes a review path or a different title for the rejected result title', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  const card = result(p, root, 'Салон А', 'https://yandex.ru/clck/jsredir?opaque=1', 'Лесная, 5');
  const unrelated = p.element('a', '', { href: 'https://other.org' }, card);
  p.element('h3', 'Салон Б', {}, unrelated);
  p.element('span', 'reviews.org/a', { class: 'Organic-Path' }, card);
  p.element('a', 'Отзывы', { href: 'https://reviews.org/a' }, card);
  assert.deepEqual(p.run().results, []);
});

test('a duplicate text card can still supply a missing direct public link', () => {
  const p = page();
  const root = p.element('ul', '', { id: 'search-result' });
  result(p, root, 'Салон А', 'https://yandex.ru/clck/jsredir?id=1', 'Мира, 10');
  result(p, root, 'Салон А', 'https://salon.org/a', 'Мира, 10');
  const data = p.run();
  assert.equal(data.text, 'Салон А\nМира, 10');
  assert.deepEqual(data.results.map(item => item.url), ['https://salon.org/a']);
});

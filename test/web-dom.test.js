const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { demPage } = require('../web-dom');

// A small DOM boundary double keeps these tests runnable with plain Node. The
// browser integration should additionally exercise the function in Chromium.
function page(options = {}) {
  const nodes = [];
  const textNodes = [];
  const allElements = [];
  const document = {
    title: 'Локальная страница', URL: 'https://local.test/start',
    baseURI: 'https://local.test/start', visibilityState: 'visible',
    querySelectorAll: () => nodes,
    createTreeWalker: () => {
      let i = 0;
      return { nextNode: () => textNodes[i++] || null };
    },
    contains: node => node.isConnected,
    elementFromPoint: () => document.hit || nodes.find(node => node.isConnected && !node.hidden)
  };
  function element(tag, text = '', attrs = {}, parent = null) {
    const el = {
      tagName: tag.toUpperCase(), innerText: text, textContent: text,
      parentElement: parent, ownerDocument: document, isConnected: true,
      hidden: false, disabled: false, isContentEditable: false,
      attrs: { ...attrs }, style: {}, clicks: 0,
      getAttribute(name) { return this.attrs[name] ?? null; },
      hasAttribute(name) { return Object.hasOwn(this.attrs, name); },
      getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; },
      getBoundingClientRect() { return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 }; },
      contains(node) { for (; node; node = node.parentElement) if (node === this) return true; return false; },
      closest(selector) {
        for (let node = this; node; node = node.parentElement) {
          if (selector === 'form' && node.tagName === 'FORM') return node;
        }
        return null;
      },
      querySelectorAll() { return allElements.filter(node => node !== this && this.contains(node)); },
      scrollIntoView() {}, click() { this.clicks++; if (this.onClick) this.onClick(); }
    };
    if (!parent && document.body) el.parentElement = document.body;
    allElements.push(el);
    return el;
  }
  document.documentElement = element('html');
  document.body = element('body', '', {}, document.documentElement);
  function add(tag, text, attrs, parent) {
    const el = element(tag, text, attrs, parent);
    nodes.push(el);
    if (text) textNodes.push({ nodeValue: text, parentElement: el });
    return el;
  }
  const context = vm.createContext({ document, location: { get href() { return document.URL; } },
    crypto: options.crypto || webcrypto, URL, NodeFilter: { SHOW_TEXT: 4 }, innerWidth: 800, innerHeight: 600,
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...el.style }) });
  function run(command) {
    // executeScript serializes a fresh function each time, so state must not be
    // kept on the function object or inside a module closure.
    context.command = command;
    return JSON.parse(JSON.stringify(vm.runInContext(`(${demPage.toString()})(command, ${!!options.background})`, context)));
  }
  return { document, nodes, textNodes, add, element, run };
}

function click(p, snapshot, id = snapshot.elements?.[0]?.id) {
  return p.run({ action: 'click', pageId: snapshot.pageId, targetId: id });
}

test('inspect returns rendered text and useful links and buttons', () => {
  const p = page();
  p.add('a', 'Дальше', { href: '/next' });
  p.add('button', 'Показать ещё', { type: 'button' });
  p.add('div', 'Открыть меню', { role: 'button' });
  const result = p.run({ action: 'inspect' });
  assert.equal(result.url, 'https://local.test/start');
  assert.equal(result.title, 'Локальная страница');
  assert.match(result.pageId, /^[\da-f-]{36}$/);
  assert.match(result.text, /Дальше.*Показать ещё/s);
  assert.deepEqual(result.elements, [
    { id: '1', label: 'Дальше', kind: 'link', href: 'https://local.test/next' },
    { id: '2', label: 'Показать ещё', kind: 'button' },
    { id: '3', label: 'Открыть меню', kind: 'button' }
  ]);
});

test('one snapshot grants exactly one click even across serialized injections', () => {
  const p = page(); const button = p.add('button', 'Открыть');
  const result = p.run({ action: 'inspect' });
  assert.deepEqual(click(p, result), { clicked: true });
  assert.equal(button.clicks, 1);
  assert.throws(() => click(p, result));
  assert.equal(button.clicks, 1);
});

test('a newer inspect replaces old ids and includes dynamically inserted nodes', () => {
  const p = page(); p.add('button', 'Первый');
  const old = p.run({ action: 'inspect' });
  p.add('button', 'Новый');
  const fresh = p.run({ action: 'inspect' });
  assert.notEqual(fresh.pageId, old.pageId);
  assert.equal(fresh.elements.length, 2);
  assert.throws(() => click(p, old));
  p.document.hit = p.nodes[1];
  assert.deepEqual(click(p, fresh, '2'), { clicked: true });
});

test('inspect excludes hidden text, editable values and unsafe controls', () => {
  const p = page();
  p.add('button', 'Разрешённая');
  const hidden = p.add('div', 'Секрет'); hidden.style.display = 'none';
  p.add('button', 'Скрытый потомок', {}, hidden);
  p.add('input', 'Пароль', { type: 'password', value: 'secret' });
  p.add('textarea', 'Неотправленный текст');
  p.add('script', 'Код страницы');
  p.add('button', 'Отключена').disabled = true;
  p.add('button', 'Удалить аккаунт');
  p.add('a', 'Файл', { href: '/file', download: '' });
  p.add('a', 'Код', { href: 'javascript:alert(1)' });
  p.add('a', 'Письмо', { href: 'mailto:a@b.test' });
  const form = p.element('form');
  p.add('button', 'Подтвердить', {}, form);
  p.add('button', 'Сброс', { type: 'reset' });
  const result = p.run({ action: 'inspect' });
  assert.deepEqual(result.elements.map(e => e.label), ['Разрешённая']);
  assert.doesNotMatch(result.text, /Секрет|Скрытый потомок|Пароль|Неотправленный|Код страницы/);
});

test('inspect respects all transport limits', () => {
  const p = page(); p.document.title = 'Я'.repeat(250);
  p.add('p', 'Т'.repeat(13000));
  for (let i = 0; i < 90; i++) p.add('button', `Кнопка ${i} ${'д'.repeat(180)}`);
  const result = p.run({ action: 'inspect' });
  assert.equal(result.title.length, 200);
  assert.equal(result.text.length, 12000);
  assert.equal(result.elements.length, 80);
  assert.equal(result.elements[0].label.length, 160);
});

for (const [name, mutate] of [
  ['URL changes', p => { p.document.URL += '#changed'; }],
  ['node is removed', (p, b) => { b.isConnected = false; }],
  ['node is replaced', (p, b) => { b.isConnected = false; p.add('button', 'Открыть'); }],
  ['label changes beyond its transmitted prefix', (p, b) => { b.innerText += ' новый'; }],
  ['node becomes hidden', (p, b) => { b.style.visibility = 'hidden'; }],
  ['node becomes disabled', (p, b) => { b.disabled = true; }],
  ['node becomes a submit button', (p, b) => { b.attrs.type = 'submit'; b.attrs.form = 'payment'; }],
  ['another element covers the click', p => { p.document.hit = p.element('div', 'Overlay'); }],
  ['tab is hidden', p => { p.document.visibilityState = 'hidden'; }],
]) {
  test(`click rejects stale target when ${name}`, () => {
    const p = page(); const b = p.add('button', 'Открыть ' + 'а'.repeat(180), { type: 'button' });
    const result = p.run({ action: 'inspect' }); mutate(p, b);
    assert.throws(() => click(p, result));
    assert.equal(b.clicks, 0);
  });
}

test('click checks the full destination, including base URL changes', () => {
  for (const mutate of [b => { b.attrs.href = '/other'; }, (b, p) => { p.document.baseURI = 'https://else.test/'; }]) {
    const p = page(); const b = p.add('a', 'Дальше', { href: '/next' });
    const result = p.run({ action: 'inspect' }); mutate(b, p);
    assert.throws(() => click(p, result)); assert.equal(b.clicks, 0);
  }
});

test('click accepts a child at the hit point and dynamic text elsewhere', () => {
  const p = page(); const b = p.add('button', 'Открыть', { type: 'button' });
  const result = p.run({ action: 'inspect' });
  p.add('p', 'Счётчик обновился'); p.document.hit = p.element('span', 'Открыть', {}, b);
  assert.deepEqual(click(p, result), { clicked: true });
});

test('unknown actions, selectors and invalid target ids never execute page code', () => {
  const p = page(); const b = p.add('button', 'Открыть');
  for (const command of [null, {}, { action: 'evaluate', code: 'alert(1)' }, { action: 'click', selector: 'button' }]) {
    assert.throws(() => p.run(command));
  }
  const result = p.run({ action: 'inspect' });
  assert.throws(() => click(p, result, '__proto__'));
  assert.equal(b.clicks, 0);
});

test('privileged pages and oversized destinations are unavailable', () => {
  const p = page(); p.document.URL = 'file:///private/profile';
  assert.throws(() => p.run({ action: 'inspect' }));
  p.document.URL = 'https://local.test/';
  p.add('a', 'Слишком длинная ссылка', { href: '/'+ 'x'.repeat(2100) });
  assert.equal(p.run({ action: 'inspect' }).elements.length, 0);
  p.document.URL += 'y'.repeat(2100);
  assert.throws(() => p.run({ action: 'inspect' }));
});


test('inspect creates UUID4 in an insecure HTTP context without randomUUID', () => {
  const p = page({ crypto: { getRandomValues: array => webcrypto.getRandomValues(array) } });
  p.document.URL = 'http://local.test/start';
  const first = p.run({ action: 'inspect' });
  const second = p.run({ action: 'inspect' });
  assert.match(first.pageId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first.pageId, second.pageId);
});

test('inspect excludes descendants of all editable fields', () => {
  const p = page();
  p.add('p', 'Общедоступный текст');
  for (const attrs of [{ contenteditable: '' }, { contenteditable: 'plaintext-only' },
    { role: 'textbox' }, { role: 'searchbox' }, { role: 'combobox' }, { role: 'spinbutton' }]) {
    const field = p.element('div', '', attrs);
    p.add('span', 'Приватный черновик', {}, field);
    p.add('button', 'Внутри поля', {}, field);
  }
  p.add('div', 'Обычный текст', { contenteditable: 'false' });
  const result = p.run({ action: 'inspect' });
  assert.equal(result.text, 'Общедоступный текст\nОбычный текст');
  assert.deepEqual(result.elements, []);
});

test('inspect includes rendered text below the viewport', () => {
  const p = page(); const below = p.add('p', 'Нижняя часть документа');
  below.getBoundingClientRect = () => ({ left: 10, top: 2000, right: 110, bottom: 2030, width: 100, height: 30 });
  assert.equal(p.run({ action: 'inspect' }).text, 'Нижняя часть документа');
});

test('click scrolls a below-the-fold target and permits a fresh snapshot', () => {
  const p = page(); const b = p.add('button', 'Показать ниже', { type: 'button' });
  b.getBoundingClientRect = () => ({ left: 10, top: 2000, right: 110, bottom: 2030, width: 100, height: 30 });
  b.scrollIntoView = () => {
    b.getBoundingClientRect = () => ({ left: 10, top: 200, right: 110, bottom: 230, width: 100, height: 30 });
  };
  const result = p.run({ action: 'inspect' });
  assert.deepEqual(click(p, result), { clicked: true });
  const next = p.run({ action: 'inspect' });
  assert.deepEqual(click(p, next), { clicked: true });
  assert.equal(b.clicks, 2);
});


test('inspect omits whole clickable containers with editable descendants before reading their labels', () => {
  for (const [tag, attrs] of [['a', { href: '/next' }], ['div', { role: 'button' }], ['button', { type: 'button' }]]) {
    for (const [fieldTag, fieldAttrs] of [['textarea', {}], ['input', { type: 'password' }],
      ['div', { contenteditable: '' }], ['span', { contenteditable: 'plaintext-only' }], ['div', { role: 'textbox' }]]) {
      const p = page();
      const container = p.add(tag, 'Открыть', attrs);
      p.add(fieldTag, 'PRIVATE DRAFT', fieldAttrs, container);
      // innerText on the real container includes editable descendants even
      // though its own direct text node contains only the public label.
      Object.defineProperty(container, 'innerText', { get() { throw Error('Must not read private aggregate text'); } });
      const result = p.run({ action: 'inspect' });
      assert.deepEqual(result.elements, []);
      assert.doesNotMatch(result.text, /PRIVATE DRAFT/);
    }
  }
});

test('a newly inserted editable descendant revokes a previously safe click', () => {
  const p = page(); const b = p.add('button', 'Открыть', { type: 'button' });
  const snapshot = p.run({ action: 'inspect' });
  p.add('textarea', 'PRIVATE DRAFT', {}, b);
  assert.throws(() => click(p, snapshot));
  assert.equal(b.clicks, 0);
});

test('nested role buttons cannot bypass unsafe ancestor hyperlinks', () => {
  for (const href of ['javascript:alert(1)', 'data:text/html,test', 'mailto:user@site.test', '/file%0Aname']) {
    const p = page(); const link = p.add('a', 'Дальше', { href });
    p.add('span', 'Дальше', { role: 'button' }, link);
    assert.deepEqual(p.run({ action: 'inspect' }).elements, []);
  }
});

test('containers cannot hide unsafe links behind a button role', () => {
  const p = page(); const container = p.add('div', 'Открыть', { role: 'button' });
  p.add('a', 'Открыть', { href: 'javascript:alert(1)' }, container);
  assert.deepEqual(p.run({ action: 'inspect' }).elements, []);
});

test('encoded controls are skipped per link without losing the usable page', () => {
  const p = page();
  for (const href of ['/file%0aname', '/file%0Dname', '/file%00name', '/file\nname'])
    p.add('a', 'Недопустимый адрес', { href });
  p.add('a', 'Хорошая ссылка', { href: '/good?q=two%20words' });
  const result = p.run({ action: 'inspect' });
  assert.deepEqual(result.elements, [{ id: '1', label: 'Хорошая ссылка', kind: 'link', href: 'https://local.test/good?q=two%20words' }]);
});

test('an innocent aria-label cannot hide a visibly dangerous action', () => {
  for (const text of ['Оплатить заказ', 'Удалить аккаунт', 'Send message', 'Buy now', 'Оплатить: 500 ₽', 'Удалить?']) {
    const p = page(); p.add('button', text, { type: 'button', 'aria-label': 'Продолжить' });
    assert.deepEqual(p.run({ action: 'inspect' }).elements, []);
  }
});

test('visible label changes invalidate the click even when aria-label is unchanged', () => {
  const p = page(); const b = p.add('button', 'Первый раздел', { type: 'button', 'aria-label': 'Открыть' });
  const snapshot = p.run({ action: 'inspect' });
  b.innerText = 'Второй раздел';
  assert.throws(() => click(p, snapshot));
  assert.equal(b.clicks, 0);
});

test('a target exposes its visible caption alongside a different accessible name', () => {
  const p = page(); p.add('button', 'Показать ещё', { type: 'button', 'aria-label': 'Следующая страница' });
  const result = p.run({ action: 'inspect' });
  assert.match(result.elements[0].label, /Показать ещё/);
  assert.match(result.elements[0].label, /Следующая страница/);
});

test('a safe anchor is the single target when its child also has a button role', () => {
  const p = page(); const a = p.add('a', 'Раздел', { href: '/section' });
  p.add('span', 'Раздел', { role: 'button' }, a);
  assert.deepEqual(p.run({ action: 'inspect' }).elements,
    [{ id: '1', label: 'Раздел', kind: 'link', href: 'https://local.test/section' }]);
});

test('hidden Chromium can read and hit-test a link without triggering a second window', () => {
  const p = page({background:true});
  p.document.visibilityState = 'hidden';
  const link = p.add('a', 'Дальше', { href: 'https://other.test/next', target:'_blank' });
  const result = p.run({action:'inspect'});
  assert.equal(result.elements.length, 1);
  assert.deepEqual(click(p, result), {href:'https://other.test/next'});
  assert.equal(link.clicks, 0);
  assert.throws(() => click(p, result));
});

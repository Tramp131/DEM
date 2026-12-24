// This function is serialized into a Chromium isolated world. Keep every
// dependency inside it; the isolated world's global retains only the last map.
function demPage(command, background) {
  'use strict';
  const stateKey = Symbol.for('DEM.page.snapshot.v1');
  const fail = () => { throw new Error('Страница или элемент изменились. Получите новый снимок.'); };
  if (!command || typeof command !== 'object' || Array.isArray(command)) fail();
  if (command.action !== 'inspect' && command.action !== 'click') fail();
  const allowed = command.action === 'inspect' ? ['action'] : ['action', 'pageId', 'targetId'];
  if (Object.keys(command).some(key => !allowed.includes(key))) fail();
  const url = String(location.href);
  let pageUrl;
  try { pageUrl = new URL(url); } catch { fail(); }
  if (!['http:', 'https:'].includes(pageUrl.protocol) || url.length > 2048 ||
      pageUrl.username || pageUrl.password || !document.body || (background !== true && document.visibilityState === 'hidden')) fail();

  const clean = value => String(value || '').replace(/\s+/gu, ' ').trim();
  const excluded = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);
  const editableRoles = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
  function privateField(node) {
    const editable = node.getAttribute('contenteditable');
    return ['INPUT', 'TEXTAREA', 'SELECT', 'OPTION'].includes(node.tagName) || node.isContentEditable ||
      (editable !== null && editable.toLowerCase() !== 'false') || editableRoles.has(node.getAttribute('role'));
  }
  function visible(element, interactive = false) {
    if (!element || !element.isConnected || element.ownerDocument !== document || !document.contains(element)) return false;
    for (let node = element; node; node = node.parentElement) {
      if (excluded.has(node.tagName) || node.hidden || privateField(node) ||
          node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          Number(style.opacity) === 0 || (interactive && style.pointerEvents === 'none')) return false;
      if (interactive && (node.disabled || node.getAttribute('aria-disabled') === 'true')) return false;
    }
    return element.getClientRects().length > 0;
  }
  function describe(element) {
    if (!visible(element, true)) return null;
    // innerText aggregates descendant content. Reject the entire control before
    // reading it if it could contain an editable draft or another link action.
    for (const child of element.querySelectorAll('*')) {
      if (privateField(child) || child.tagName === 'A' && child.hasAttribute('href')) return null;
    }
    // A nested role=button must never hide an ancestor link's destination.
    // The ancestor itself is offered with its real HTTP(S) URL when eligible.
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName === 'A' && parent.hasAttribute('href')) return null;
    }
    const tag = element.tagName;
    const role = element.getAttribute('role') || '';
    const visibleText = clean(element.innerText);
    const accessibleName = clean(element.getAttribute('aria-label'));
    const label = visibleText && accessibleName && visibleText !== accessibleName
      ? visibleText + ' · ' + accessibleName
      : visibleText || accessibleName || clean(element.getAttribute('title'));
    if (!label) return null;
    // These controls need a separate workflow, rather than a browsing click.
    if (/(?:\b(?:delete|remove|erase|pay|purchase|buy|checkout|send|submit|logout)\b|(?:^|[^\p{L}])(?:удалить|стереть|оплатить|купить|заказать|отправить|выйти)(?!\p{L}))/iu.test(label)) return null;
    const signature = { label, visibleText, accessibleName, tag, role };
    if (tag === 'A' && element.hasAttribute('href')) {
      if (element.hasAttribute('download')) return null;
      const rawHref = element.getAttribute('href');
      if (/[\\\p{Cc}\p{Cf}]|%(?:0[ad]|00)/iu.test(rawHref)) return null;
      let href;
      try { href = new URL(rawHref, document.baseURI); } catch { return null; }
      if (!['http:', 'https:'].includes(href.protocol) || href.username || href.password || href.href.length > 2048 ||
          /[\s\\\p{Cc}\p{Cf}]|%(?:0[ad]|00)/iu.test(href.href)) return null;
      return { ...signature, kind: 'link', href: href.href,
        target: element.getAttribute('target') || '', rel: element.getAttribute('rel') || '' };
    }
    if (tag !== 'BUTTON' && role !== 'button') return null;
    if (element.hasAttribute('form') || element.closest('form') && tag === 'BUTTON' &&
        (element.getAttribute('type') || 'submit').toLowerCase() !== 'button') return null;
    const type = (element.getAttribute('type') || '').toLowerCase();
    if (type === 'submit' || type === 'reset') return null;
    return { ...signature, kind: 'button', type };
  }

  if (command.action === 'inspect') {
    // Revoke the old map even if inspection fails midway.
    globalThis[stateKey] = null;
    let pageId;
    if (typeof crypto.randomUUID === 'function') {
      pageId = crypto.randomUUID();
    } else {
      // randomUUID is secure-context-only; ordinary HTTP pages still provide
      // getRandomValues. Construct RFC 4122 UUID4 with the same random source.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      pageId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    const targets = new Map();
    const elements = [];
    for (const element of document.querySelectorAll('a[href],button,[role="button"]')) {
      const description = describe(element);
      if (!description) continue;
      const id = String(elements.length + 1);
      const item = { id, label: description.label.slice(0, 160), kind: description.kind };
      if (description.kind === 'link') item.href = description.href;
      elements.push(item);
      targets.set(id, { element, description: JSON.stringify(description) });
      if (elements.length === 80) break;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let text = '';
    let node;
    while (text.length < 12000 && (node = walker.nextNode())) {
      if (!visible(node.parentElement)) continue;
      const value = clean(node.nodeValue);
      if (value) text += (text ? '\n' : '') + value;
    }
    globalThis[stateKey] = { pageId, document, root: document.documentElement, url, targets };
    return { url, title: clean(document.title).slice(0, 200), text: text.slice(0, 12000), pageId, elements };
  }

  const snapshot = globalThis[stateKey];
  if (typeof command.pageId !== 'string' || typeof command.targetId !== 'string' ||
      !/^[1-9]\d{0,2}$/.test(command.targetId) || !snapshot || snapshot.pageId !== command.pageId) fail();
  const target = snapshot.targets.get(command.targetId);
  if (!target) fail();
  // Once a valid target is attempted, no delivered command can execute twice.
  globalThis[stateKey] = null;
  if (snapshot.document !== document || snapshot.root !== document.documentElement || snapshot.url !== url) fail();
  const { element } = target;
  const unchanged = () => JSON.stringify(describe(element)) === target.description;
  if (!unchanged()) fail();
  element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (String(location.href) !== snapshot.url || (background !== true && document.visibilityState === 'hidden') || !unchanged()) fail();
  const rect = element.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) fail();
  const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  if (!hit || !element.contains(hit)) fail();
  // The host follows the exact reviewed href in this guest, even for
  // target=_blank. A page handler cannot substitute another destination.
  if (background === true && element.tagName === 'A') return { href: describe(element).href };
  element.click();
  return { clicked: true };
}

if (typeof module !== 'undefined') module.exports = { demPage };

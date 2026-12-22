// Electron executes the serialized function in an isolated world. Keep all
// dependencies inside it and return only bounded, plain search-result data.
function readSearchResults() {
  'use strict';
  const clean = value => String(value || '').replace(/\s+/gu, ' ').trim();
  const select = (root, selector) => Array.from(root.querySelectorAll(selector));
  const excludedCards = new Set();
  let page;
  try { page = new URL(location.href); } catch { return { state: 'waiting' }; }
  if (page.protocol !== 'https:' || !['yandex.ru', 'www.yandex.ru'].includes(page.hostname) ||
      page.username || page.password || !document.body) return { state: 'waiting' };
  if (/^\/(?:showcaptcha|captcha)(?:\/|$)/i.test(page.pathname)) return { state: 'captcha' };
  if (!/^\/search\/?$/.test(page.pathname)) return { state: 'waiting' };

  const blockedTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED',
    'HEADER', 'FOOTER', 'NAV', 'FORM', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SVG']);
  const blockedRoles = new Set(['navigation', 'banner', 'contentinfo', 'menu', 'menubar', 'menuitem',
    'dialog', 'alertdialog', 'search', 'tablist', 'tab', 'toolbar', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'listbox']);
  const privateClass = /^(?:account|userid|usermenu|useravatar|userprofile|userinfo|useraccount|headeruser|headerdesktop|passport|login|profile|personal|savedplaces|searchform|searchbox|suggest|serp-navigation|visually-hidden|sr-only)/i;
  function rendered(element, captcha = false) {
    if (!element || !element.isConnected || element.ownerDocument !== document || !document.contains(element)) return false;
    for (let node = element; node; node = node.parentElement) {
      if (excludedCards.has(node)) return false;
      const editable = node.getAttribute('contenteditable');
      if (node.hidden || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
      if (!captcha && (node.hasAttribute('data-private') || blockedTags.has(node.tagName) || blockedRoles.has(node.getAttribute('role')) ||
          node.isContentEditable || (editable !== null && editable.toLowerCase() !== 'false') ||
          `${node.getAttribute('class') || ''} ${node.getAttribute('id') || ''}`.split(/\s+/)
            .some(name => privateClass.test(name)))) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
          style.contentVisibility === 'hidden' || Number(style.opacity) === 0 ||
          /^rect\(\s*0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?[, ]+0(?:px)?\s*\)$/.test(style.clip || '') ||
          /^inset\(50%\)$/.test(style.clipPath || '')) return false;
    }
    return Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0) ||
      getComputedStyle(element).display === 'contents';
  }

  const captchaNodes = '#captcha,.captcha,.Captcha,.CheckboxCaptcha,.AdvancedCaptcha,.SmartCaptcha,[data-testid="captcha"]';
  if (/^(?:ой!?|проверка безопасности|captcha|smartcaptcha|just a moment[.!…]*)$/i.test(clean(document.title)) ||
      select(document, captchaNodes).some(node => rendered(node, true)) ||
      select(document, 'iframe[src]').some(node => /(?:showcaptcha|smartcaptcha|\/captcha\/)/i.test(node.getAttribute('src')) && rendered(node, true)))
    return { state: 'captcha' };

  function visibleText(root, limit, skip = null) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let text = '';
    let node;
    while (text.length < limit && (node = walker.nextNode())) {
      if (!rendered(node.parentElement) || skip && skip.contains(node.parentElement)) continue;
      const value = clean(node.nodeValue);
      if (value) text += (text ? '\n' : '') + value;
    }
    return text.slice(0, limit);
  }

  function publicUrl(anchor) {
    const raw = anchor.getAttribute('href') || '';
    if (!raw || /^[#?]/.test(raw) || /[\\\p{Cc}\p{Cf}]|%(?:0[ad]|00)/iu.test(raw) || anchor.hasAttribute('download')) return null;
    let url;
    try { url = new URL(raw, page.href); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.replace(/\.$/, '');
    // Avoid local and literal network addresses. Search destinations are never
    // resolved or fetched by this reader.
    if (!host.includes('.') || /^\d+(?:\.\d+){3}$/.test(host) || host.startsWith('[') ||
        /\.(?:localhost|local|lan|home|internal|test|invalid|example|onion)$/i.test(host)) return null;
    if (/(?:^|\.)(?:yandex\.(?:ru|com)|ya\.ru)$/i.test(host) &&
        (/^(?:passport|id|accounts?|mail|disk|oauth|auth|login|yabs|an|mc|click|clck|redirect)\./i.test(host) ||
        /^\/(?:clck|click|redir|redirect|search|yandsearch|showcaptcha|captcha|auth|login|passport)(?:\/|$)/i.test(url.pathname))) return null;
    // An arbitrary query parameter or fragment can contain an identifier,
    // tracking data, or a token. Only the origin and public path are returned.
    url.search = '';
    url.hash = '';
    return url.href.length <= 2048 ? url.href : null;
  }

  const cardSelectors = '.serp-item,.SerpItem,.Organic,.organic,[data-cid],.GeoSearch,.GeoSearch-Item,.MapSnippet,.BusinessCard,.CompaniesList,.OrgList-Item';
  const roots = select(document, '#search-result,#search-results,.SerpList,.serp-list').filter(node => rendered(node));
  const mainRoots = select(document, 'main,[role="main"]').filter(node => rendered(node));
  const scopes = roots.length ? roots : mainRoots;
  const cards = new Set();
  for (const root of scopes) {
    if (root.matches(cardSelectors)) cards.add(root);
    for (const card of select(root, roots.length ? `${cardSelectors},article,li` : cardSelectors))
      if (rendered(card)) cards.add(card);
  }
  // Search widgets sometimes render in a separate result column. Only named
  // result cards are eligible outside a known result container.
  for (const card of select(document, '.serp-item,.SerpItem,.GeoSearch,.GeoSearch-Item,.MapSnippet,.BusinessCard,.CompaniesList,.OrgList-Item'))
    if (rendered(card)) cards.add(card);
  const topCards = [...cards].filter(card => {
    for (let parent = card.parentElement; parent; parent = parent.parentElement) if (cards.has(parent)) return false;
    return true;
  });

  const emptySelectors = '.EmptySearchResults,.EmptySerp,.serp-empty,.NoResults,.serp-item_type_empty';
  const empty = select(document, emptySelectors).filter(node => rendered(node));
  const headingSelector = 'h1,h2,h3,h4,.OrganicTitle-Link,.OrganicTitle,.organic__title,.Link_theme_outer';
  // Attribute a visible ad label to its nearest result card, so one promoted
  // business cannot erase an enclosing map with other public businesses.
  for (const card of cards) {
    if (card.matches('.serp-item_type_adv,.serp-item_type_ad,[data-fast-name="adv"]')) {
      excludedCards.add(card);
      continue;
    }
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const marker = node.parentElement;
      if (!/^(?:промо|реклама|sponsored|advertisement)$/iu.test(clean(node.nodeValue)) ||
          !rendered(marker) || marker.closest(headingSelector) || marker.closest('a')) continue;
      let owner = marker;
      while (owner && !cards.has(owner)) owner = owner.parentElement;
      if (owner === card) { excludedCards.add(card); break; }
    }
  }
  const results = [];
  const seen = new Set();
  const seenText = new Set();
  let text = '';
  for (const card of topCards) {
    if (text.length >= 12000 && results.length >= 10) break;
    if (excludedCards.has(card) || empty.some(node => node.contains(card) || card.contains(node))) continue;
    // A duplicate may be the only copy with a usable public URL. Deduplicate
    // text and links independently, without using truncated prefixes as keys.
    if (text.length < 12000) {
      const cardText = visibleText(card, 12001);
      if (cardText && !seenText.has(cardText)) {
        if (cardText.length <= 12000) seenText.add(cardText);
        text += (text ? '\n' : '') + cardText.slice(0, 12000 - text.length);
      }
    }
    if (results.length >= 10) continue;
    const anchors = select(card, 'a[href]').filter(anchor => rendered(anchor));
    const titles = anchors.filter(anchor => anchor.closest(headingSelector) || select(anchor, headingSelector).length);
    const firstTitle = titles.length ? clean(visibleText(titles[0], 200)) : '';
    // A visible result-path is evidence for a direct destination. Never unpack
    // a tracking URL or replace a missing title with a review/social link.
    const paths = select(card, '.Organic-Path,.Path-Item,.organic__url-text,.OrganicSubtitle')
      .filter(node => rendered(node))
      .map(node => clean(visibleText(node, 2048)))
      .filter(value => /^(?:https?:\/\/)?[\p{L}\d-]+(?:\.[\p{L}\d-]+)+(?:\/[^\s]*)?$/u.test(value))
      .map(value => {
        try {
          const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
          return url.host + url.pathname;
        } catch { return ''; }
      });
    const candidates = titles.length ? [
      titles[0],
      ...titles.slice(1).filter(anchor => clean(visibleText(anchor, 200)) === firstTitle),
      ...anchors.filter(anchor => !titles.includes(anchor) &&
        /^(?:(?:официальный )?сайт|перейти на сайт|official (?:site|website)|website|visit website)$/iu.test(clean(visibleText(anchor, 200))) && paths.some(path => {
        const address = publicUrl(anchor);
        if (!address) return false;
        const url = new URL(address);
        return url.host + url.pathname === path;
      })),
    ] : anchors;
    for (const anchor of candidates) {
      const url = publicUrl(anchor);
      const title = titles.length && !titles.includes(anchor) ? firstTitle : clean(visibleText(anchor, 200));
      if (!url || !title) continue;
      if (!seen.has(url)) {
        seen.add(url);
        results.push({ title, url, snippet: clean(visibleText(card, 1000, anchor)) });
      }
      break;
    }
  }
  if (!text && !results.length) return { state: empty.length ? 'empty' : 'waiting' };
  return { state: 'ready', title: clean(document.title).slice(0, 200), text: text.slice(0, 12000), results };
}

module.exports = { readSearchResults };

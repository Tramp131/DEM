'use strict'
// The background page runs this function in an isolated world on the chat page.
// It must be self-contained and use only the DOM, never the site's own JS.
function demAlicePage({ op, prompt }) {
  const url = new URL(location.href)
  const error = error => ({ error })
  const wait = { wait:true }
  if (url.origin !== 'https://alice.yandex.ru' || url.username || url.password) return error('changed')
  const one = selector => document.querySelector(selector)
  if (one('iframe[src*="captcha"], .CheckboxCaptcha, .SmartCaptcha, [data-testid="captcha"]'))
    return error('captcha')
  const notice = one('[role="alert"], [role="dialog"], [data-testid="toast-container"]')?.innerText || ''
  if (/лимит|слишком много запросов/i.test(notice)) return error('limit')
  if (/войдите|нужна авторизация/i.test(notice)) return error('login')
  const users = document.querySelectorAll('.AliceTextBubble_from_user')
  const answers = document.querySelectorAll('.AliceTextBubble_from_alice, [data-testid="alice-text-bubble-animated"]')
  const normalize = value => value.replace(/\s+/g,' ').trim()
  if (op === 'read') {
    if (!users.length) return wait
    if (users.length !== 1 || normalize(users[0].textContent) !== normalize(prompt)) return error('changed')
    if (one('button[aria-label="Алиса, стоп"], button[aria-label="Остановить генерацию"]') ||
        !one('[data-testid="message-completion-marker"], [data-testid="context-menu_good-answer-button"]')) return wait
    const markdown = document.querySelectorAll(
      '[data-testid="message-bubble-container"] [data-testid="markdown-text"], ' +
      '[data-testid="message-bubble-container"] [data-testid="futuris-card-renderer-progressive-markdown"]',
    )
    const text = Array.from(markdown.length ? markdown : answers,
      element => element.innerText.trim()).filter(Boolean).join('\n\n')
    // Some streaming layouts mount the text one render after the marker.
    if (!text) return wait
    return text.length > 32000 ? error('tooLong') : {text}
  }
  // Existing messages or a draft indicate another conversation or user action.
  if (url.pathname !== '/' || users.length || answers.length) return error('changed')
  const field = one('textarea[data-testid="inputbase-textarea"]')
  if (!field || field.disabled || field.readOnly || !field.getClientRects().length) return wait
  if (op === 'prepare') {
    if (field.value) return error('busy')
    if (field.maxLength > 0 && prompt.length > field.maxLength) return error('tooLong')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(field, prompt)
    field.dispatchEvent(new Event('input',{bubbles:true}))
    return {ok:true}
  }
  if (op !== 'submit' || field.value !== prompt.replace(/\r\n?/g, '\n')) return error('changed')
  const send = one('button[data-testid="oknyx"][aria-label="Отправить"]')
  if (!send || send.disabled || !send.getClientRects().length) return wait
  send.click()
  return {ok:true}
}
module.exports = { demAlicePage }

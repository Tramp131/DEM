'use strict'
// Бюджет контекста. Оценка грубая: 2,5 символа на токен с запасом для русского.
const { headAndTail } = require('./terminal')

const estimate = (value) => Math.ceil(JSON.stringify(value ?? '').length / 2.5)
const isResult = (m) =>
  m.role === 'tool' || (m.role === 'user' && m.content.startsWith('{"dem_result"'))

function limitFor(p) {
  return p.contextLength || (p.type === 'ollama' ? 32000 : 128000)
}

// Возвращает копии: исходный диалог не изменяется.
function fit(messages, tools, limit) {
  const budget = limit - Math.min(8192, Math.floor(limit / 4))
  let list = messages
  const size = () => estimate(list) + estimate(tools || [])
  if (size() <= budget) return { messages, trimmed: false, fits: true }

  const shorten = (keep, chars) => {
    const results = list.filter(isResult)
    const old = new Set(results.slice(0, Math.max(0, results.length - keep)))
    list = list.map((m) =>
      old.has(m) && m.content.length > chars
        ? { ...m, content: isResult(m) && m.role === 'user'
          ? JSON.stringify({ dem_result: headAndTail(JSON.parse(m.content).dem_result, chars) })
          : headAndTail(m.content, chars) }
        : m)
  }
  shorten(2, 1500)

  // Целые старые ходы: от сообщения пользователя до следующего. Пары вызова
  // инструмента и результата не разрываются.
  let dropped = false
  while (size() > budget) {
    const starts = list.flatMap((m, i) => (m.role === 'user' && !isResult(m) ? [i] : []))
    if (starts.length < 2) break
    list = [...list.slice(0, starts[0]), ...list.slice(starts[1])]
    dropped = true
  }
  if (dropped && list[0]?.role === 'system')
    list = [{ ...list[0], content: list[0].content +
      '\nБолее ранние сообщения опущены из-за размера контекста.' }, ...list.slice(1)]

  for (const chars of [8000, 3000, 1000]) {
    if (size() <= budget) break
    shorten(0, chars)
  }
  return { messages: list, trimmed: true, fits: size() <= budget }
}

module.exports = { estimate, limitFor, fit }

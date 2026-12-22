'use strict'
// Shared by the renderer and main process. Only this turn's typed request
// can select browser mode. No page content, model reply or file goes here.
function safeAddress(value) {
  const invalid = () => Error('Нужен адрес HTTP или HTTPS без логина и пароля')
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\/[^/]/i.test(value) ||
      /[\s\\\p{Cc}\p{Cf}]|%(?:0[ad]|00)/iu.test(value)) throw invalid()
  let url
  try { url = new URL(value) } catch { throw invalid() }
  if (!url.hostname || url.username || url.password || url.href.length > 2048) throw invalid()
  return url.href
}
function webIntent(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  const explicit = /^\/web(?:\s|$)/i.test(raw)
  if (input.includes('\n\nФайл ')) {
    if (explicit) throw Error('Уберите вложения перед работой с браузером')
    return null
  }
  if (!explicit && raw.startsWith('/')) return null
  const task = raw.replace(/^\/web\s*/i, '').replace(/^(?:(?:пожалуйста|дем|dem|можешь|можете|please)[,!\s]+)+/iu, '').trim()
  const link = task.match(/\bhttps?:\/\/[^\s<>"'«»]+/iu)
  const domain = !link && task.match(/(?:^|[\s(«"'])([\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.(?:ru|рф|com|net|org|io|dev|app|ai|co|su|by|kz|edu|gov|info|me|biz|online|test|example)(?::\d+)?(?:[/?#][^\s<>"'«»]*)?)(?=$|[\s.,!?;«»"')])/iu)
  const address = link?.[0] || domain?.[1]
  // Words in a URL's path or query are data, never an action instruction.
  const withoutLinks = task.replace(/\bhttps?:\/\/[^\s<>"'«»]+/giu, ' ')
  const instruction = domain ? withoutLinks.replace(domain[1], ' ') : withoutLinks
  const onlineSearch = /^(?:найди|покажи|search)\s+(?:в интернете|в сети|online)(?=[\s,.!?;:]|$)/iu.test(instruction)
  const webNoun = onlineSearch || /(?:веб[- ]?)?страниц|сайт|вкладк|браузер|ссылк|web ?page|website|browser|current tab/iu.test(instruction)
  const followAddress = !!address && /^follow(?=[\s,:]|$)/iu.test(task)
  const open = followAddress || /^(?:открой(?:те)?|открыть|перейди(?:те)?|зайди(?:те)?|запусти(?:те)?|покажи|найди|open|visit|browse|search)(?=[\s,:]|$)/iu.test(task)
  const clickAtStart = !followAddress && /^(?:нажми(?:те)?|кликни(?:те)?|щёлкни|щелкни|click|follow)(?=[\s,:]|$)/iu.test(task)
  const analyzeAtStart = /^(?:проанализируй|анализируй|изучи|проверь|прочитай|разбери|посмотри|перескажи|опиши|сравни|что на|что в|analy[sz]e|read|summari[sz]e)(?=[\s,:]|$)/iu.test(task)
  if (!explicit && !open && !clickAtStart && !analyzeAtStart) return null
  const localNetwork = !onlineSearch && /(?:локальн\S*\s+(?:ip|айпи|адрес)|скорост[ьи]\s+(?:доступа\s+(?:в|к)\s+)?интернет)/iu.test(instruction)
  const terminalTask = /(?:^|[\s,])(?:(?:через|в|из|с помощью)\s+(?:терминал|powershell|curl\b|bash\b|zsh\b|cmd\b)|(?:результат|вывод|запуск)\s+команд)/iu.test(instruction)
  const fileTask = /(?:^|[\s,])(?:(?:в|из)\s+(?:pdf\b|файл|папк)|(?:файл(?:а|е|у|ом|ы|ов|ам|ами|ах)?|папк[ауеи]|вложения|pdf\b)(?=$|[\s,.]))/iu.test(instruction)
  const explanatory = /(?:^|\s)(?:как открыть|как перейти|пример кода|how to )/iu.test(instruction)
  if (!explicit && (localNetwork || terminalTask || fileTask || explanatory)) return null
  const element = clickAtStart && /(?:кнопк|меню|элемент|«[^»]+»|"[^"]+"|'[^']+')/iu.test(instruction)
  if (!explicit && !webNoun && !address && !element) return null
  if (/(?:^|[\s«"'])(?!(?:http|https):)[a-z][a-z0-9+.-]*:(?:\/\/|[^\s])/iu.test(instruction) ||
      /(?:^|\s)(?:javascript|file|data|mailto|about|chrome|edge|shell|vbscript):/iu.test(instruction))
    throw Error('Для открытия страниц разрешены только HTTP и HTTPS')
  if (task.length > 8000) throw Error('Сократите задание для браузера до 8000 символов')
  const actions = address ? instruction.replace(/^(?:перейди(?:те)?\s+по(?:\s+ссылке)?|follow(?:\s+(?:the\s+)?link)?|открой(?:те)?\s+вкладку)(?=[\s,:]|$)/iu, '') : instruction
  const click = (clickAtStart || /(?:нажм[иу]|нажат[ьи]|кликн|щёлк|щелк|перейди по|выбери|открой (?:пункт|меню|раздел|вкладку|первую ссылку)|\bclick\b|\bfollow\b)/iu.test(actions)) &&
    !/(?:не\s+(?:(?:нужно|надо|следует)\s+)?(?:нажима|клика|переход|выбира)|без (?:нажат|клик|переход)|do not click|don't click|without clicking)/iu.test(actions)
  let token = address
  const noNavigation = /(?:не\s+(?:(?:нужно|надо|следует)\s+)?(?:открыва|переход)|без\s+(?:открыти|переход)|do not open|without opening)/iu.test(instruction)
  if (token && !open && noNavigation) {
    if (!explicit && !/(?:текущ|открыт[ауюо]|подключ[её]нн|current tab|this page)/iu.test(instruction)) return null
    if (!analyzeAtStart && !clickAtStart) throw Error('Укажите действие на текущей странице без перехода')
    token = undefined
  }
  if (token) {
    const start = task.indexOf(token)
    if (task[start - 1] === '(' && token.endsWith(')')) token = token.slice(0, -1)
    // Sentence punctuation after a bare host is usually incidental. A path,
    // query or fragment may use those characters; preserve them verbatim.
    if (!explicit && link && !/[/?#]/.test(token.replace(/^https?:\/\//i, '')))
      token = token.replace(/[.,!;:]+$/u, '')
  }
  let url = token && safeAddress(link ? token : 'https://' + token)
  let search = false
  const destination = instruction.split(/\s+(?:и|затем|and)\s+(?:нажми|кликни|изучи|проанализируй|перескажи|проверь|посмотри|click|analyze|summarize)/iu)[0].trim()
  const existing = /(?:текущ|открыт[ауюо]|подключ[её]нн|этой|эту|на страниц|во вкладке|current tab|this page)/iu.test(destination)
  const openElement = /^(?:открой(?:те)?\s+(?:пункт|меню|раздел|вкладку|первую ссылку)|перейди(?:те)?\s+по\s+ссылке)(?=[\s,:]|$)/iu.test(destination)
  const explicitDestination = explicit && /^(?:открой(?:те)?|открыть|перейди(?:те)?|зайди(?:те)?|найди|open|visit|browse|search)(?=[\s,:]|$)/iu.test(destination)
  if (!url && open && !existing && !openElement && (webNoun || explicitDestination)) {
    const query = destination.replace(/^\S+[\s,:]+/u, '')
      .replace(/^(?:(?:в (?:браузере|интернете|сети)|(?:веб[- ]?)?страниц[уаеы]|сайт|по ссылке|на сайт|website|in (?:the )?browser)\s+)+/iu, '')
      .trim()
    if (!query || /^(?:сайт|страницу|браузер|ссылку|веб-страницу|в браузере)$/iu.test(query))
      throw Error('Укажите адрес страницы или название сайта')
    url = safeAddress('https://yandex.ru/search/?text=' + encodeURIComponent(query))
    search = true
  }
  const analyze = !url || analyzeAtStart || click ||
    /(?:изучи|проанализируй|перескажи|прочитай|опиши|посмотри|проверь|сравни|выясни|узнай|расскажи|\b(?:analy[sz]e|read|summari[sz]e|check)\b)/iu.test(actions) ||
    !!(explicit && !open && /[\p{L}\d]/u.test(instruction))
  const instructionForModel = domain && url ? task.replace(domain[1], new URL(url).origin) : task
  return { url, search, click, analyze, task: instructionForModel || 'Кратко опиши содержание открытой страницы.' }
}
if (typeof module !== 'undefined') module.exports = { webIntent, safeAddress }

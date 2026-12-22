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
// Recognize search instructions separately from navigation and current-page tasks.
const onlineSource = '(?:в (?:Яндекс[е]?|интернете|сети|браузере)|через Яндекс|на Яндексе|online)'
const internetSource = new RegExp('^' + onlineSource + '$', 'iu')
const searchSource = '(?:' + onlineSource + '|(?:на|в|во) (?:(?:этой|текущей|открытой|подключ[её]нной) )?(?:странице|вкладк[еи]|тексте)|in (?:the )?current tab|on this page)'
const leadingSearchSource = new RegExp('^(' + searchSource + ')(?=[\\s,:]|$)[\\s,:]*', 'iu')
const trailingSearchSource = new RegExp('[\\s,]+(' + searchSource + ')[\\s,.!?;:]*$', 'iu')
const negatedPageSource = /[\s,]+(?:а\s+)?не\s+(?:на|в|во)\s+(?:(?:этой|текущей|открытой|подключ[её]нной)\s+)?(?:странице|вкладк[еи]|тексте)[\s,.!?;:]*$/iu
const searchAction = /^(?:найди(?:те)?|поищи(?:те)?|ищи(?:те)?|покажи(?:те)?|поиск|search)(?=[\s,:]|$)[\s,:]*/iu

function searchRequest(task, explicit, searchCommand) {
  const leading = task.match(leadingSearchSource)
  const body = leading ? task.slice(leading[0].length) : task
  const verb = body.match(searchAction)
  if (!verb && !searchCommand) return null
  let query = body.slice(verb?.[0].length || 0)
    .replace(/^мне\s+/iu, '')
    .split(/(?:\s+(?:и|затем|and|then)\s+|,\s*(?:(?:и|затем|and|then)\s+)?)(?:не\s+)?(?:нажм\S*|нажима\S*|клик\S*|щёлк\S*|щелк\S*|перейди|выбери|открой|открывай|изучи|проанализируй|перескажи|проверь|посмотри|расскажи|выясни|сравни|click|analy[sz]e|summari[sz]e)(?=[\s,.!:]|$)/iu)[0].trim()
  query = query.replace(negatedPageSource, '')
    .replace(/[\s,]+(?:(?:но|и)\s+)?не\s+(?:(?:нужно|надо|следует)\s+)?(?:ищи|искать|поищи|выполняй поиск|используй поиск)\s+в (?:Яндексе|интернете|сети)[\s,.!?;:]*$/iu, '').trim()
  const before = query.match(leadingSearchSource)
  if (before) query = query.slice(before[0].length)
  const after = query.match(trailingSearchSource)
  if (after) query = query.slice(0, -after[0].length).trim()
  query = query.replace(/^[\s,:]+|[\s,]+$/gu, '')
  const sources = [leading?.[1], before?.[1], after?.[1]].filter(Boolean)
  const online = sources.some(source => internetSource.test(source))
  // «В сети» at the end can describe a computer or another local resource.
  const explicitOnline = sources.some(source => internetSource.test(source) && !/^в сети$/iu.test(source)) ||
    [leading?.[1], before?.[1]].some(source => /^в сети$/iu.test(source))
  // Without an explicit Internet search, only clear public subjects qualify.
  const place = /^(?:сало?н\p{L}*|парикмахер\p{L}*|барбер\p{L}*|ресторан\p{L}*|кафе|магазин\p{L}*|аптек\p{L}*|больниц\p{L}*|поликлиник\p{L}*|клиник\p{L}*|пункт\p{L}*\s+(?:выдачи|при[её]ма|проката)|банкомат\p{L}*|отел\p{L}*|гостиниц\p{L}*|заправ\p{L}*|метро|останов\p{L}*|станци\p{L}*|музе\p{L}*|теат\p{L}*)(?=\s|[,.!?]|$)/iu
  const nearby = /^ближайш\p{L}*\s+/iu
  const nearestPlace = nearby.test(query) && place.test(query.replace(nearby, ''))
  const nearest = nearestPlace ||
    (place.test(query) && /(?:выбери\s+ближайш|ближе всего|рядом со мной)/iu.test(task))
  const publicSubject = nearestPlace ||
    (place.test(query) && /(?:^|\s)(?:рядом|поблизости|недалеко)(?:\s|[,.!?]|$)/iu.test(query)) ||
    /^(?:(?:прогноз погоды|погоду|сайт)\s+\S+|расписание\s+(?:музе\p{L}*|теат\p{L}*|кино\p{L}*|поезд\p{L}*|автобус\p{L}*|рейс\p{L}*))/iu.test(query)
  const current = sources.some(source => !internetSource.test(source) &&
    (!/^(?:на|в|во) открытой вкладк[еи]$/iu.test(source) || !publicSubject))
  if (verb && /^покажи/iu.test(verb[0]) && !online && !current && !searchCommand) return null
  return { query, current, online, explicitOnline, nearest, requested: searchCommand || online || explicit || publicSubject }
}

function nonpublicSearch(task) {
  const secrets = /(?:^|[^\p{L}\d])(?:парол\p{L}*|секрет\p{L}*|токен\p{L}*|api[ _-]?key|ключ(?:а|и|ей|ом)?|(?:credit|банковск\p{L}*|плат[её]жн\p{L}*)\s+(?:карт\p{L}*|card)|логин\p{L}*|password|private key|access token|\.env)(?=$|[^\p{L}\d])/iu
  const filesAndCode = /(?:^|[^\p{L}\d])(?:файл\p{L}*|папк\p{L}*|вложен\p{L}*|чат\p{L}*|переписк\p{L}*|исходник\p{L}*|репозитор\p{L}*|терминал\p{L}*|powershell|bash|zsh|(?:в|из)\s+(?:мо[её]м\s+|нашем\s+)?(?:коде|кода|проекте)|(?:мо[йяеиё]|наш[аеи]?)\s+(?:код|документ\p{L}*|проект\p{L}*|истори\p{L}*|данн\p{L}*|адрес\p{L}*))(?=$|[^\p{L}\d])|(?:^|\s)(?:[a-z]:\\|~\/|\.\.?\/|\/(?:Users|home|tmp|etc|var)\/)/iu
  const localDevice = /(?:^|[^\p{L}\d])(?:локальн\p{L}*|(?:на|у|с|в|мой|моего)\s+(?:(?:мо[её]м|нашем|этом)\s+)?(?:компьютер\p{L}*|ПК|ноутбук\p{L}*)|сетев\p{L}*\s+(?:настрой\p{L}*|адаптер\p{L}*|интерфейс\p{L}*)|(?:внешн\p{L}*|мой|my)\s+(?:ip|айпи)|ip[- ]адрес\p{L}*|настрой\p{L}*\s+(?:сет\p{L}*|роутер\p{L}*|wi-fi))(?=$|[^\p{L}\d])/iu
  const personal = /(?:^|[^\p{L}\d])(?:(?:мо[йяеиё]|наш[аеи]?)\s+(?:(?:домашн\p{L}*|личн\p{L}*|мобильн\p{L}*|почтов\p{L}*)\s+)?(?:номер\s+(?:телефон\p{L}*|паспорт\p{L}*)|телефон\p{L}*|адрес\p{L}*|e-?mail|почт\p{L}*|паспорт\p{L}*)|номер\s+паспорт\p{L}*|паспортн\p{L}*\s+данн\p{L}*)(?=$|[^\p{L}\d])|[\w.%+-]+@[\w.-]+\.[a-z]{2,}|(?:^|\D)(?:\+7|8)[ ()-]*\d{3}[ ()-]*\d{3}[ -]*\d{2}[ -]*\d{2}(?=$|\D)/iu
  const accessToken = /(?:^|[^\w])(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]{12,}\.[a-z0-9_-]+\.[a-z0-9_-]+)(?=$|[^\w])/i
  return [secrets, filesAndCode, localDevice, personal, accessToken].some(pattern => pattern.test(task))
}

function webIntent(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  const searchCommand = /^\/search(?:\s|$)/i.test(raw)
  const explicit = searchCommand || /^\/web(?:\s|$)/i.test(raw)
  if (!explicit && raw.startsWith('/')) return null
  const task = raw.replace(/^\/(?:web|search)\s*/i, '').replace(/^(?:(?:пожалуйста|дем|dem|можешь|можете|please)[,!\s]+)+/iu, '').trim()
  const attachment = task.indexOf('\n\nФайл ')
  if (attachment >= 0) {
    if (explicit || searchRequest(task.slice(0, attachment), false, false)?.explicitOnline)
      throw Error('Уберите вложения перед работой с браузером')
    return null
  }
  const link = task.match(/\bhttps?:\/\/[^\s<>"'«»]+/iu)
  const domain = !link && task.match(/(?:^|[\s(«"'])([\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.(?:ru|рф|com|net|org|io|dev|app|ai|co|su|by|kz|edu|gov|info|me|biz|online|test|example)(?::\d+)?(?:[/?#][^\s<>"'«»]*)?)(?=$|[\s.,!?;«»"')])/iu)
  const address = link?.[0] || domain?.[1]
  // Words in a URL's path or query are data, never an action instruction.
  const withoutLinks = task.replace(/\bhttps?:\/\/[^\s<>"'«»]+/giu, ' ')
  const instruction = domain ? withoutLinks.replace(domain[1], ' ') : withoutLinks
  const requestedSearch = searchRequest(task, explicit, searchCommand)
  const onlineSearch = requestedSearch?.online
  const explicitSearch = !!requestedSearch && (explicit || requestedSearch.explicitOnline)
  const webNoun = onlineSearch || /(?:веб[- ]?)?страниц|сайт|вкладк|браузер|ссылк|web ?page|website|browser|current tab/iu.test(instruction)
  const followAddress = !!address && /^follow(?=[\s,:]|$)/iu.test(task)
  const open = !!requestedSearch || followAddress || /^(?:открой(?:те)?|открыть|перейди(?:те)?|зайди(?:те)?|запусти(?:те)?|покажи|найди|open|visit|browse|search)(?=[\s,:]|$)/iu.test(task)
  const clickAtStart = !followAddress && /^(?:нажми(?:те)?|кликни(?:те)?|щёлкни|щелкни|click|follow)(?=[\s,:]|$)/iu.test(task)
  const analyzeAtStart = /^(?:проанализируй|анализируй|изучи|проверь|прочитай|разбери|посмотри|перескажи|опиши|сравни|что на|что в|analy[sz]e|read|summari[sz]e)(?=[\s,:]|$)/iu.test(task)
  if (!explicit && !open && !clickAtStart && !analyzeAtStart) return null
  const localNetwork = !onlineSearch && /(?:локальн\S*\s+(?:ip|айпи|адрес)|скорост[ьи]\s+(?:доступа\s+(?:в|к)\s+)?интернет)/iu.test(instruction)
  const terminalTask = /(?:^|[\s,])(?:(?:через|в|из|с помощью)\s+(?:терминал|powershell|curl\b|bash\b|zsh\b|cmd\b)|(?:результат|вывод|запуск)\s+команд)/iu.test(instruction)
  const fileTask = /(?:^|[\s,])(?:(?:в|из)\s+(?:pdf\b|файл|папк)|(?:файл(?:а|е|у|ом|ы|ов|ам|ами|ах)?|папк[ауеи]|вложения|pdf\b)(?=$|[\s,.]))/iu.test(instruction)
  const explanatory = /(?:^|\s)(?:как открыть|как перейти|пример кода|how to )/iu.test(instruction)
  if (requestedSearch && (nonpublicSearch(task) || localNetwork || terminalTask || fileTask || (!explicitSearch && explanatory) ||
      /(?:^|[\s,])(?:не\s+(?:(?:нужно|надо|следует)\s+)?(?:ищи|искать|поищи|выполняй поиск|используй (?:поиск|интернет)|в (?:Яндексе|интернете|сети))|без\s+(?:поиска|интернета)|только\s+проанализируй)(?=[\s,.;!?]|$)/iu.test(instruction))) {
    if (explicitSearch) throw Error('Для поиска используйте только публичный запрос без личных или локальных данных')
    return null
  }
  if (!explicit && !explicitSearch && (localNetwork || terminalTask || fileTask || explanatory)) return null
  const element = clickAtStart && /(?:кнопк|меню|элемент|«[^»]+»|"[^"]+"|'[^']+')/iu.test(instruction)
  if (!explicit && !webNoun && !address && !element && !requestedSearch?.requested && !requestedSearch?.current) return null
  if (/(?:^|[\s«"'])(?!(?:http|https):)[a-z][a-z0-9+.-]*:(?:\/\/|[^\s])/iu.test(instruction) ||
      /(?:^|\s)(?:javascript|file|data|mailto|about|chrome|edge|shell|vbscript):/iu.test(instruction))
    throw Error('Для открытия страниц разрешены только HTTP и HTTPS')
  if (task.length > 8000) throw Error('Сократите задание для браузера до 8000 символов')
  const actions = address ? instruction.replace(/^(?:перейди(?:те)?\s+по(?:\s+ссылке)?|follow(?:\s+(?:the\s+)?link)?|открой(?:те)?\s+вкладку)(?=[\s,:]|$)/iu, '') : instruction
  const selectControl = /выбери/iu.test(actions) && (!requestedSearch || requestedSearch.current ||
    /выбери\s+(?:кнопку|пункт|вкладку|ссылку|первую ссылку)/iu.test(actions))
  const click = (clickAtStart || selectControl || /(?:нажм[иу]|нажима|нажат[ьи]|кликн|щёлк|щелк|перейди по|открой (?:пункт|меню|раздел|вкладку|первую ссылку)|\bclick\b|\bfollow\b)/iu.test(actions)) &&
    !/(?:не\s+(?:(?:нужно|надо|следует)\s+)?(?:нажима|клика|переход|выбира)|без (?:нажат|клик|переход)|do not click|don't click|without clicking)/iu.test(actions)
  if (searchCommand && (requestedSearch.current || analyzeAtStart || click ||
      /^(?:не\s+|открой(?:те)?\s+|перейди(?:те)?\s+|зайди(?:те)?\s+|open\s+|visit\s+)/iu.test(task)))
    throw Error('Укажите только запрос для поиска в Яндексе. Для работы со страницей используйте /web')
  if (requestedSearch?.current) return { url: undefined, search: false, click, analyze: true, task }
  if (requestedSearch && (!address || explicitSearch)) {
    if (!requestedSearch.requested) return null
    if (link || /(?:^|[\s(«"'])(?:[\p{L}\d-]+\.)+[\p{L}]{2,}(?::\d+|[/?#])/iu.test(task))
      throw Error('Укажите для поиска название сайта или домен без URL, пути и параметров')
    const query = requestedSearch.query
    if (!query) throw Error('Укажите запрос для поиска в Яндексе')
    const url = safeAddress('https://yandex.ru/search/?text=' + encodeURIComponent(query))
    return { url, search: true, ...(click ? {} : { autoSearch: true, nearest: requestedSearch.nearest }), click, analyze: true, task }
  }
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

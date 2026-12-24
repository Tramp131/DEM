'use strict'
const { randomUUID, createHash } = require('node:crypto')
const { imageInfo } = require('./images')
const { detectPaint, paintMessages, resolvePaint } = require('./studio-paint-intent')
const { rankingMessages, rankCandidates } = require('./studio-ranking')
const { containsSecret } = require('./alice-prompts')
const { composeMessages, parseComposition, queryFallback } = require('./studio-composition')

const flux = { profile:'dem-flux', model:'flux2-klein-4b', name:'FLUX.2 klein 4B · локально' }
const free = { profile:'alice-free', model:'alice-free' }
// The visible previews can take up to 24 MiB. Keep previous batches in
// memory only, with a separate hard bound per pending search.
const MAX_CHOICE_BYTES = 96 * 1024 * 1024
const planningBlocked = error => /отменена|секрет|изменилось|не подключена/i.test(error.message)
const expired = () => Error('Предложение устарело. Отправьте задание ещё раз.')
const unavailable = error => error.code === 'NO_IMAGE' || [400, 404, 405, 415, 422, 501].includes(error.status)
const imageOnly = /(?:^|\/)(?:gpt-image|dall-e|flux|stable-diffusion|sdxl|imagen)(?:[-./]|$)/i
const dataURL = bytes => 'data:' + imageInfo(bytes).mime + ';base64,' + bytes.toString('base64')

// The web UI occasionally prepends its code block toolbar to the JSON.
// Do not extract data out of arbitrary prose, nested objects or instructions.
function aliceContent(text) {
  return text.trim().replace(/^(?:(?:json|text|plaintext|javascript|js|jsonc|код)\s+)?(?:(?:Переносить|Свернуть|Развернуть|Копировать|Копировать код|Copy|Wrap|Collapse)\s+){1,6}(?=\{)/iu, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*/g, match => match.startsWith('//') ? '' : match)
}

function searchQuery(phrase) {
  if (typeof phrase !== 'string' || phrase.length > 100 || !/^[\p{L}\p{M}\p{N} ’'-]+$/u.test(phrase) ||
      !/[\p{L}\p{N}]/u.test(phrase) || /\d[\d -]{6,}\d/.test(phrase) || containsSecret(phrase))
    throw Error('Укажите ключевые слова без адресов и личных данных, до 100 знаков.')
  return phrase.trim().replace(/ +/g, ' ')
}

function createFlow({
  accounts, consent, askAlice, askConnected, draw, searchImages, localEditor,
  prepare, transform, makeDeck, selected, imageResult,
}) {
  // At most one draft per tab. Cached photos live with their draft and
  // never enter the document library unless the user applies them.
  const drafts = new Map()
  function clear(mode) {
    clearTimeout(drafts.get(mode)?.timer)
    drafts.delete(mode)
  }
  function keep(draft) {
    clear(draft.mode)
    draft.timer = setTimeout(() => clear(draft.mode), 30 * 60 * 1000)
    draft.timer.unref?.()
    drafts.set(draft.mode, draft)
  }
  function lookup(token) {
    const draft = [...drafts.values()].find(d => d.token === token)
    if (!draft) throw expired()
    return draft
  }
  function modelSelection(args) {
    if (args.profile === undefined && args.model === undefined) return free
    if (args.profile === free.profile && args.model === free.model) return free
    const p = accounts.visible().find(x => x.id === args.profile)
    if (!p || p.signedOut || p.planDisabled || !args.model ||
        !(p.models?.includes(args.model) || p.model === args.model))
      throw Error('Эта модель больше не подключена. Выберите Алису AI или доступное подключение.')
    const images = p.type === 'openai' && p.preset !== 'alice' && !p.auth
    const generator = images && imageOnly.test(args.model)
    // A user-defined Images API may expose an arbitrary model ID.
    const custom = images && !p.preset && new URL(p.url).hostname !== 'api.openai.com'
    return { profile:p.id, model:args.model, generator, canDraw:generator || custom, url:p.url, type:p.type, auth:p.auth }
  }
  async function plan(spec, messages, info, signal) {
    if (spec !== free) {
      const current = modelSelection(spec)
      if (current.url !== spec.url || current.type !== spec.type || current.auth !== spec.auth)
        throw Error('Подключение изменилось. Повторите запрос.')
      return askConnected(spec, messages, info, signal)
    }
    const text = messages.map(m => m.content).join('\n\n')
    if (containsSecret(text)) throw Error('В задании или слайдах есть возможные секретные данные. Уберите их перед отправкой Алисе.')
    if (text.length > 96000) throw Error('Для бесплатной Алисы сократите документ или выберите другую модель.')
    signal.throwIfAborted()
    if (!await consent({ ...info, recipient:'https://alice.yandex.ru', model:'Алиса AI · бесплатно', free:true }))
      throw Error('Передача отменена')
    signal.throwIfAborted()
    const content = await askAlice(text, signal)
    signal.throwIfAborted()
    return { content:aliceContent(content) }
  }
  // Only an explicit user selection may send the photo to a second provider.
  // Remember the destination in main so a changed connection cannot take its place.
  function availableEditors(localOnly = false) {
    const editors = localEditor ? [flux] : []
    if (localOnly) return editors
    for (const p of accounts.visible()) {
      if (!p.id || p.type !== 'openai' || p.auth || p.preset === 'alice' || p.signedOut || p.planDisabled) continue
      for (const model of new Set([...(p.models || []), p.model])) {
        if (typeof model !== 'string' || !model || !imageOnly.test(model)) continue
        const editor = modelSelection({profile:p.id,model})
        if (editor.generator) editors.push({...editor, name:p.name || p.id})
      }
    }
    return editors
  }
  async function editLocally(file, prompt, signal) {
    signal.throwIfAborted()
    const data = await localEditor(file.data, prompt, signal)
    signal.throwIfAborted()
    const item = await imageResult(data, file, signal)
    clear('image')
    return {item, text:'FLUX.2 klein 4B обработала фото локально. Исходное фото сохранено.'}
  }
  async function applyEditor(draft, index, signal) {
    const editor = Number.isInteger(index) && draft.editors?.[index]
    if (!editor || draft.groups || draft.mode !== 'image' || !draft.id) throw expired()
    if (editor === flux) return editLocally(await selected(draft.id,'image'), draft.editPrompt, signal)
    const active = modelSelection(editor)
    if (!active.generator || active.url !== editor.url) throw expired()
    const file = await selected(draft.id,'image')
    const data = await draw(active,draft.editPrompt,file,signal)
    signal.throwIfAborted()
    const item = await imageResult(data,file,signal)
    clear(draft.mode)
    return {item, text:'Редактор подготовил новую версию. Исходное фото сохранено.'}
  }
  async function paintPreview(draft, spec, file, prompt, intent, signal) {
    const info = {
      purpose:'Выбор объекта и цвета для локальной перекраски',
      data:'Только текст задания. Фотография останется на компьютере.', prompt,
    }
    let reply
    if (!spec.generator) {
      try { reply = await plan(spec, paintMessages(prompt), info, signal) }
      catch (error) {
        signal.throwIfAborted()
        if (!intent.color || planningBlocked(error)) throw error
      }
    }
    signal.throwIfAborted()
    const paint = resolvePaint(intent, reply, prompt)
    if (!paint) throw Error('Укажите цвет для перекраски, например «зелёный» или #32934a.')
    draft.paint = paint
    draft.token = randomUUID()
    keep(draft)
    const recolor = {token:draft.token, ...paint, dataUrl:dataURL(file.data)}
    return {recolor, text:'Проверьте выделение и цвет. Изменения сохранятся отдельной версией.'}
  }
  async function applyRecolor(draft, args, signal) {
    if (!draft.paint || draft.mode !== 'image' || !draft.id) throw expired()
    const {color, tolerance, points} = args
    const unit = x => Number.isFinite(x) && x >= 0 && x <= 1
    if (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color) ||
        !Number.isInteger(tolerance) || tolerance < 1 || tolerance > 100 ||
        !Array.isArray(points) || points.length > 16)
      throw Error('Проверьте цвет и параметры выделения.')
    const seeds = Array.from(points, p => {
      if (!p || !unit(p.x) || !unit(p.y) || typeof p.exclude !== 'boolean')
        throw Error('Укажите точку на фото.')
      return {x:p.x, y:p.y, exclude:p.exclude}
    })
    if ((draft.paint.anchor === 'manual' || seeds.length) && !seeds.some(p=>!p.exclude))
      throw Error('Укажите область перекраски на фото.')
    const file = await selected(draft.id,'image')
    const item = await transform(file, {}, signal, {anchor:draft.paint.anchor,color,tolerance,points:seeds})
    clear(draft.mode)
    return { item, text:'Цвет изменён локально. Исходное фото сохранено.' }
  }
  function offer(draft, text) {
    draft.token = randomUUID()
    draft.groups = null
    keep(draft)
    const queries = draft.targets.map(t => t.query)
    const offer = {token:draft.token, queries}
    if (draft.editors?.length) offer.editors = draft.editors.map(editor => editor === flux
      ? {name:flux.name, model:flux.model, local:true} : {name:editor.name, model:editor.model})
    return {text,offer}
  }
  function propose(draft, generationFailed = false) {
    const prefix = draft.retry ? 'После выбора фото я отдельно запрошу текст слайдов у модели. ' : draft.mode === 'deck'
      ? (draft.result.slides ? 'План презентации готов. ' : 'Правки подготовлены. ') : ''
    if (draft.editPrompt) draft.editors = availableEditors(generationFailed)
    const action = draft.mode === 'image' && draft.id
      ? 'Найти другое изображение вместо художественной правки? Оригинал сохранится.'
      : 'Поискать подходящие изображения?'
    const reason = generationFailed ? 'Модель не смогла создать изображение. ' :
      'В этом режиме модель не генерирует изображения. '
    const edit = draft.editors?.[0] === flux
      ? 'Можно изменить исходное фото локально с помощью FLUX.2 klein 4B. '
      : draft.editors?.length ? 'Можно передать исходное фото подключённому редактору. DEM запросит подтверждение. ' : ''
    return offer(draft, prefix + reason + edit + action +
      ' Проверьте фразы ниже. Если вы выберете поиск, встроенный браузер DEM отправит их целиком, без сокращений, только в Яндекс Картинки. Перед публикацией проверьте права на изображения.' +
      (draft.mode === 'deck' ? ' Затем с вашего разрешения модель сравнит названия и описания с темой слайда и предложит по три варианта.' : ''))
  }
  function assign(draft, target, bytes, credit) {
    const alias = 'visual' + (draft.aliases.size + 1)
    draft.aliases.set(alias, bytes)
    const field = target.field
    field.image = alias
    if (!credit) return
    if (field.op || (field.notes || '').length + credit.length + 2 > 12000) field.credit = credit
    else field.notes = [field.notes, credit].filter(Boolean).join('\n\n')
  }
  async function textAfterRefusal(draft, signal) {
    const { prompt } = draft.retry
    const { kind, payload, info } = await prepare({
      id:draft.id, mode:'deck', prompt, images:[...draft.aliases.values()],
    }, signal)
    const messages = composeMessages(kind, payload)
    messages[0].content += '\nФотография уже выбрана пользователем. Верни только текстовый план. Рисовать и искать не нужно. Укажи место для одной готовой иллюстрации через imagePrompt.'
    info.purpose = 'Подготовка текста слайдов для выбранной иллюстрации. Фото не отправляется.'
    const reply = await plan(draft.spec, messages, info, signal)
    signal.throwIfAborted()
    const { result, targets } = parseComposition(reply, kind, payload)
    if (!result || !targets.length || (kind === 'edit' && targets.length !== 1))
      throw Error('Модель не подготовила слайды для выбранной картинки. Уточните задание или выберите другую модель.')
    draft.result = result
    draft.targets = [targets[0]]
    delete draft.retry
  }
  async function finish(draft, signal, images = []) {
    if (draft.retry) await textAfterRefusal(draft, signal)
    const credits = images.map(i => [i.title, i.credit, i.source].join(' · '))
    const source = draft.id ? await selected(draft.id, draft.mode === 'deck' ? 'pptx' : 'image') : null
    let item
    if (draft.mode === 'deck') {
      // A retry after a failed export must start from the original plan. Clone
      // targets and plan together so their shared slide references survive.
      const copy = structuredClone({ result:draft.result, targets:draft.targets })
      copy.aliases = new Map(draft.aliases)
      images.forEach((value,i) => assign(copy, copy.targets[i], value.data, credits[i]))
      item = await makeDeck(source, copy.result, copy.aliases, signal)
    } else item = await imageResult(images[0].data, source, signal, credits[0])
    clear(draft.mode)
    const title = draft.mode === 'deck' ? 'Презентация готова.' :
      source ? 'Подобрана замена. Исходная картинка сохранена.' : 'Изображение добавлено в Студию.'
    return { item, text:[title, ...credits].join('\n') }
  }
  async function compose(args, signal) {
    const { mode, id, prompt } = args
    if (!['deck','image'].includes(mode)) throw Error('Выберите вкладку Студии')
    const spec = args.profile === flux.profile ? flux : modelSelection(args)
    if (spec === flux) {
      if (!localEditor || args.model !== flux.model) throw Error('Локальный редактор FLUX.2 klein 4B недоступен.')
      if (mode !== 'image' || !id) throw Error('Откройте исходное фото во вкладке «Изображения».')
    }
    const { file, payload, kind, aliases, info } = await prepare(args, signal)
    clear(mode)
    if (spec === flux) return editLocally(file, payload.task, signal)
    const draft = { mode, id, aliases, spec:spec.generator ? free : spec }
    if (kind === 'transform') {
      const intent = detectPaint(prompt)
      if (intent) return paintPreview(draft,spec,file,prompt,intent,signal)
      draft.editPrompt = prompt
    }
    if (mode === 'image' && spec.canDraw) {
      try {
        const bytes = await draw(spec, prompt, file, signal)
        return { item:await imageResult(bytes, file, signal), text:'Изображение готово.' }
      } catch (error) {
        signal.throwIfAborted()
        if (!unavailable(error)) throw error
        const query = queryFallback(prompt) || (localEditor && file ? 'фото' : '')
        if (!query) throw Error('Уточните, что должно быть на изображении.')
        draft.targets = [{ query }]
        return propose(draft, true)
      }
    }
    const messages = composeMessages(kind, payload)
    if (spec.generator)
      info.purpose = 'Алиса AI подготовит текст и структуру слайдов. Выбранная модель создаст иллюстрации после отдельного подтверждения.'
    let composition, reply
    try {
      reply = await plan(draft.spec, messages, info, signal)
      signal.throwIfAborted()
      composition = parseComposition(reply, kind, payload)
    } catch (error) {
      signal.throwIfAborted()
      // An unavailable or malformed plan may offer the original request
      // for explicit editing. Never treat model output as an edit instruction.
      if (!draft.editPrompt || planningBlocked(error)) throw error
      if (!localEditor && (!reply || !/(?:добав|убер|удали|дорис|замен|перерис|remove|replace|redraw|add\b)/iu.test(prompt) ||
          !availableEditors().length)) throw error
      const query = queryFallback(prompt) || (localEditor ? 'фото' : '')
      if (!query) throw error
      draft.targets = [{query}]
      return propose(draft)
    }
    const { answer, result, targets, needsText } = composition
    if (needsText) {
      const query = queryFallback(prompt)
      if (!query) throw Error('Уточните тему для поиска изображения.')
      draft.retry = { prompt }
      draft.targets = [{ query }]
      return propose(draft)
    }
    if (answer) return { text:answer }
    if (result.options) return { item:await transform(file, result.options, signal), text:'Изображение обработано локально.' }
    Object.assign(draft, { result, targets })
    while (spec.canDraw && targets.length) {
      const target = targets[0]
      try {
        const bytes = await draw(spec, target.prompt, null, signal)
        assign(draft, target, bytes)
        targets.shift()
      } catch (error) {
        signal.throwIfAborted()
        if (!unavailable(error)) throw error
        return propose(draft, true)
      }
    }
    if (targets.length) return propose(draft)
    return finish(draft, signal)
  }
  async function rankSlides(draft, signal, targets = draft.targets, excludedSources) {
    // Equal search phrases can correspond to different slides. Reuse the
    // Yandex Images listing, but let the planner rank each slide independently.
    const groups = [], cache = new Map()
    for (const {query, context} of targets) {
      signal.throwIfAborted()
      if (!cache.has(query)) cache.set(query, await searchImages.candidates(query, signal, excludedSources))
      signal.throwIfAborted()
      const candidates = cache.get(query)
      if (candidates.length < 3) return { missing:query }
      groups.push({query, context, candidates})
    }
    const messages = rankingMessages(groups)
    let reply
    if (!messages.some(message => containsSecret(message.content))) {
      try {
        reply = await plan(draft.spec, messages, {
          purpose:excludedSources ? 'Выбор трёх новых вариантов для одной иллюстрации' :
            'Выбор трёх иллюстраций для каждой темы презентации',
          data:'Поисковые фразы, фрагменты слайдов, замысел иллюстраций и сведения об изображениях из Яндекс Картинок. Сами изображения не отправляются.',
          prompt:groups.map(group => group.query).join(', '),
        }, signal)
      } catch {
        // A declined or unavailable model must not trigger a different provider.
        signal.throwIfAborted()
      }
    }
    signal.throwIfAborted()
    return rankCandidates(groups, reply)
  }
  function previewGroup({label, pages, page}) {
    // IPC only carries the visible row. Earlier photos stay in main.
    const {query, options} = pages[page]
    return { query, label, page, pageCount:pages.length,
      options:options.map(({id, hit:{title, source, credit, data}}) => ({id, title, source, credit, preview:dataURL(data)})) }
  }
  async function loadGroup(draft, target, ranked, signal, previous) {
    signal.throwIfAborted()
    const {query, label} = target
    const maxBytes = Math.min(6 * 1024 * 1024, Math.floor(24 * 1024 * 1024 / draft.targets.length / 3))
    // Dedupe against every batch, including ones ahead of the visible page.
    // Build the next row separately so a failure leaves the draft unchanged.
    const sources = new Set(previous?.sources), hashes = new Set(previous?.hashes)
    const hits = ranked ? await searchImages.download(ranked, signal, maxBytes, hashes) :
      await searchImages(query, signal)
    signal.throwIfAborted()
    const options = []
    for (const hit of hits.slice(0, 3)) {
      const {source, data} = hit
      if (data.length > maxBytes || sources.has(source)) continue
      imageInfo(data)
      const hash = createHash('sha256').update(data).digest('hex')
      if (hashes.has(hash)) continue
      sources.add(source)
      hashes.add(hash)
      options.push({ hit, id:randomUUID() })
    }
    const pages = [...(previous?.pages || []), {query, options}]
    const bytes = (previous?.bytes || 0) + options.reduce((total, item) => total + item.hit.data.length, 0)
    return {label, pages, page:pages.length - 1, bytes, sources, hashes}
  }
  function rankingStatus(ranking, groups, more = false) {
    if (!ranking.byModel) return more
      ? 'Оценка модели недоступна. DEM подобрал три новых варианта локально по ключевым словам.'
      : 'Оценка модели недоступна. DEM подобрал варианты локально по ключевым словам.'
    // The first three entries are model picks. Download can skip duplicates
    // and unavailable files, then fill the row from the locally ranked tail.
    const replaced = groups.some(({pages, page}, i) => {
      const picks = ranking.ranked[i].slice(0, 3)
      return pages[page].options.some(option => !picks.some(pick => pick.source === option.hit.source))
    })
    if (replaced) return 'Модель оценила описания. Для повторяющихся или недоступных изображений DEM подобрал замену по ключевым словам.'
    return more ? 'Модель подобрала три новых варианта. Выберите один из них.' :
      'Модель сравнила названия и описания изображений с темами слайдов.'
  }
  function choiceGroup(draft, index) {
    if (!Number.isInteger(index) || !draft.groups?.[index])
      throw Error('Выберите иллюстрацию из текущего предложения.')
    return draft.groups[index]
  }
  function replaceGroup(draft, index, group, text, signal) {
    signal.throwIfAborted()
    if (drafts.get(draft.mode) !== draft) throw expired()
    const preview = previewGroup(group)
    draft.groups[index] = group
    draft.token = randomUUID()
    keep(draft)
    return { text, replacement:{token:draft.token, index, group:preview} }
  }
  function choicePage(draft, index, page, signal) {
    const group = choiceGroup(draft, index)
    if (!Number.isInteger(page) || page < 0 || page >= group.pages.length || page === group.page)
      throw Error('Выберите другой сохранённый набор изображений.')
    return replaceGroup(draft, index, {...group, page}, 'Показан сохранённый набор изображений.', signal)
  }
  async function more(draft, index, phrase, signal) {
    const previous = choiceGroup(draft, index)
    // Keep the slide context and model bound to the draft. An ordinary
    // request for more repeats the phrase from the currently visible set.
    const query = phrase === undefined ? previous.pages[previous.page].query : searchQuery(phrase)
    const target = {query, label:previous.label, context:draft.targets[index].context}
    // Standalone photos use Yandex Images ordering just like their initial search.
    // Only slide choices require ranking with a model and slide context.
    const deck = draft.mode === 'deck'
    const ranking = deck ? await rankSlides(draft, signal, [target], previous.sources) : null
    const candidates = deck ? ranking.ranked?.[0] : await searchImages.candidates(query, signal, previous.sources)
    const group = candidates?.length >= 3 && await loadGroup(draft, target, candidates, signal, previous)
    signal.throwIfAborted()
    if (drafts.get(draft.mode) !== draft) throw expired()
    if (!group || group.pages[group.page].options.length !== 3)
      throw Error('Не удалось найти три новых изображения для «' + target.query + '». Прежние варианты и ваш выбор сохранены.')
    const bytes = draft.groups.reduce((total, row, i) => total + (i === index ? group : row).bytes, 0)
    if (bytes > MAX_CHOICE_BYTES)
      throw Error('Недостаточно места для нового набора. Выберите изображение из сохранённых вариантов.')
    const text = deck ? rankingStatus(ranking, [group], true) : 'Найдены три новых изображения.'
    return replaceGroup(draft, index, group, text, signal)
  }
  async function search(draft, edited, signal) {
    if (draft.groups) throw expired()
    const phrases = edited ?? draft.targets.map(t => t.query)
    if (!Array.isArray(phrases) || phrases.length !== draft.targets.length)
      throw Error('Проверьте число поисковых фраз')
    const queries = phrases.map(searchQuery)
    queries.forEach((query, i) => { draft.targets[i].query = query })
    const deck = draft.mode === 'deck'
    const retry = query => offer(draft, 'Для «' + query + '» не удалось подобрать три разных изображения. Уточните слова или повторите поиск.')
    const ranking = deck ? await rankSlides(draft, signal) : null
    if (ranking?.missing) return retry(ranking.missing)
    const groups = []
    for (const [i, target] of draft.targets.entries()) {
      const group = await loadGroup(draft, target, ranking?.ranked[i], signal)
      if (deck && group.pages[0].options.length < 3) return retry(target.query)
      if (!group.pages[0].options.length)
        return offer(draft, 'Для «' + target.query + '» ничего не найдено. Повторите поиск или уточните задание.')
      groups.push(group)
    }
    if (drafts.get(draft.mode) !== draft) throw expired()
    draft.groups = groups
    draft.token = randomUUID()
    keep(draft)
    return {
      text:deck ? rankingStatus(ranking, groups) + ' Для каждой иллюстрации есть три варианта.' : 'Выберите изображение.',
      choices:{ token:draft.token, groups:groups.map(previewGroup) },
    }
  }
  async function applyOriginals(draft, picked, signal) {
    // Keep only successful downloads from the current selection so a failed
    // slide can be retried without contacting the other publishers again.
    const cache = draft.originals ??= new Map()
    for (const hit of cache.keys()) if (!picked.includes(hit)) cache.delete(hit)
    const images = []
    let size = 0
    for (const [i, hit] of picked.entries()) {
      signal.throwIfAborted()
      let data = cache.get(hit)
      if (!data) {
        try {
          data = await searchImages.original(hit, signal)
          imageInfo(data)
        } catch {
          signal.throwIfAborted()
          const label = draft.groups[i].label
          throw Error((label ? label + '. ' : '') +
            'Не удалось загрузить оригинал. Повторите попытку или выберите другое изображение.')
        }
      }
      signal.throwIfAborted()
      if (drafts.get(draft.mode) !== draft) throw expired()
      size += data.length
      if (size > 32 * 1024 * 1024)
        throw Error('Оригиналы занимают больше 32 МиБ. Выберите другие изображения для презентации.')
      cache.set(hit, data)
      images.push({...hit, data})
    }
    return finish(draft, signal, images)
  }
  async function run(args, signal) {
    if (args.action === 'compose') return compose(args, signal)
    const draft = lookup(args.token)
    if (args.action === 'discard') {
      clear(draft.mode)
      return { text:'Задание отменено. Файлы остались без изменений.' }
    }
    if (args.action === 'applyRecolor') return applyRecolor(draft,args,signal)
    if (draft.paint) throw expired()
    if (args.action === 'applyEditor') return applyEditor(draft,args.index,signal)
    if (args.action === 'search') return search(draft, args.queries, signal)
    if (args.action === 'more') return more(draft, args.index, args.query, signal)
    if (args.action === 'choicePage') return choicePage(draft, args.index, args.page, signal)
    if (args.action !== 'apply' || !draft.groups || !Array.isArray(args.ids) || args.ids.length !== draft.groups.length)
      throw Error('Выберите изображение для каждой темы')
    const picked = draft.groups.map((group,i) => {
      const option = group.pages[group.page].options.find(item => item.id === args.ids[i])
      if (!option) throw Error('Выберите изображение из предложенных вариантов')
      return option.hit
    })
    return applyOriginals(draft, picked, signal)
  }
  run.usesLocalEditor = args => {
    if (!localEditor) return false
    if (args?.action === 'compose') return args.mode === 'image' && args.profile === flux.profile && args.model === flux.model
    if (args?.action !== 'applyEditor' || !Number.isInteger(args.index)) return false
    const draft = drafts.get('image')
    return draft?.token === args.token && draft?.editors?.[args.index] === flux
  }
  return run
}
module.exports = { createFlow }

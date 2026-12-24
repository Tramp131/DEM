'use strict'
const path = require('node:path')
const { createLibrary, exportCopy, extension } = require('./artifacts')
const { imageInfo, transformImage, describeImage, generateImage } = require('./images')
const { createFlow } = require('./studio-flow')
const { planMessages, parsePlan } = require('./studio-plan')
const { officeTask } = require('./presentation-worker')
const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const imageExt = ['jpeg', 'jpg', 'png', 'webp']
const supportsMedia = name => [...imageExt, 'pptx'].includes(extension(name))
const asUrl = bytes => 'data:' + imageInfo(bytes).mime + ';base64,' + bytes.toString('base64')
const indexName = (type, index) => type + (index + 1)
const limitFiles = files => {
  if (!Array.isArray(files) || files.length > 8) throw Error('Выберите до 8 файлов')
}
function inputText(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000)
    throw Error('Введите задание длиной до 32 000 символов')
  return prompt.trim()
}
async function askModel(p, messages, signal) {
  const api = p.type === 'responses' ? require('./responses') : require('./provider')
  return api.chat(p, messages, null, signal, () => {})
}
function createStudio({
  dir, accounts, consent, pick, selectSave, confirmReplace, render, pdf,
  askModel: ask = askModel, askAlice, searchImages, localEditor,
}) {
  const formats = {
    image: {
      extensions: imageExt, maxBytes: 16 * 1024 * 1024,
      inspect(bytes, name) {
        const info = imageInfo(bytes)
        const ext = extension(name)
        if (info.mime !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext))
          throw Error('Формат изображения не совпадает с расширением')
        return info
      },
    },
    pptx: {
      extensions: ['pptx'], maxBytes: 32 * 1024 * 1024,
      async inspect(data, _, signal) {
        return { mime: pptxMime, ...await officeTask({ action:'inspect', data }, signal) }
      },
    },
  }
  const library = createLibrary(dir, formats)
  let current
  async function selected(id, kind) {
    const file = await library.get(id)
    if (kind && file.item.kind !== kind) throw Error('Этот документ не подходит для операции')
    return file
  }
  async function withModel(spec, description, signal, invoke) {
    const { profile, model } = spec || {}
    const p = accounts.visible().find(x => x.id === profile)
    if (!p || p.signedOut || p.planDisabled || typeof model !== 'string' ||
        !model.trim() || model.length > 256 || /[\p{Cc}\p{Cf}]/u.test(model))
      throw Error('Выберите подключение и модель в студии')
    if (p.auth && !p.models.includes(model)) throw Error('Выберите доступную модель подключения')
    const { protocol, host, origin } = new URL(p.url)
    if (p.type === 'responses' && origin !== 'https://api.openai.com')
      throw Error('Проверьте адрес подключения ChatGPT')
    signal.throwIfAborted()
    if (!await consent({ recipient: protocol + '//' + host, model, ...description }))
      throw Error('Передача отменена')
    signal.throwIfAborted()
    for (let attempt = 0; ; attempt++) {
      const active = await accounts.active(profile, attempt === 1)
      if (active.url !== p.url || active.type !== p.type || active.id !== p.id ||
          active.auth !== p.auth || active.signedOut || active.planDisabled ||
          (active.auth && !active.models?.includes(model)))
        throw Error('Подключение изменилось. Повторите запрос.')
      signal.throwIfAborted()
      try {
        return await invoke({ ...active, model })
      } catch (e) {
        signal.throwIfAborted()
        if (attempt || active.auth !== 'chatgpt' || !e.expired) throw e
      }
    }
  }
  async function imageResult(data, source, signal, credit = source?.credit) {
    const { mime } = imageInfo(data)
    const base = source ? path.parse(source.item.name).name.replace(/-результат$/, '').slice(0, 100) : 'DEM'
    return library.put(base + '-результат.' + mime.slice(6), data, source?.item.id, signal, credit)
  }
  async function imageService(action, spec, file, prompt, signal) {
    if (file && file.item.kind !== 'image') throw Error('Выберите изображение')
    if (action === 'vision' && !file) throw Error('Прикрепите изображение для анализа')
    const result = await withModel(spec, {
      purpose: action === 'vision' ? 'Анализ изображения и распознавание текста' :
        file ? 'Редактирование изображения через Images API' : 'Генерация изображения через Images API',
      data: file ? 'Задание и исходное изображение целиком, включая возможные метаданные (' + file.item.name + ')' : 'Только текст задания',
      prompt,
    }, signal, p => action === 'vision'
      ? describeImage(p, file.data, prompt, signal)
      : generateImage(p, prompt, file?.data, signal))
    return action === 'vision' || action === 'draw' ? result : imageResult(result, file, signal)
  }
  async function transform(file, options, signal, paint) {
    if (file?.item.kind !== 'image') throw Error('Выберите изображение')
    const bytes = await transformImage(file.data, options, (fn, arg) => render(fn, arg, signal), paint)
    return imageResult(bytes, file, signal)
  }
  // Manual actions name items by ID. Models can use only the aliases of this request.
  async function makeDeck(file, payload, aliases, signal) {
    if (file && file.item.kind !== 'pptx') throw Error('Выберите презентацию')
    const changes = file ? payload.operations : payload.slides
    if (!Array.isArray(changes) || !changes.length || changes.length > 200 ||
        JSON.stringify(changes).length > 512000) throw Error('Проверьте размер и состав презентации')
    const images = Object.create(null), credits = new Map()
    let size = 0
    for (const change of changes) {
      signal.throwIfAborted()
      if (!change || typeof change !== 'object') throw Error('Некорректная операция')
      const key = change.image ?? change.slideData?.image
      if (key == null || key === '') continue
      if (typeof key !== 'string') throw Error('Некорректное изображение слайда')
      const id = aliases ? aliases.get(key) : key
      if (!id) throw Error('Модель выбрала недоступное изображение')
      if (!Object.hasOwn(images, key)) {
        // A generated or explicitly chosen web illustration stays in main-process
        // memory until the whole file succeeds. Never store unselected candidates.
        const image = Buffer.isBuffer(id) ? { data:id, item:imageInfo(id) } : await selected(id, 'image')
        // PowerPoint has inconsistent support for WebP. Embed a local PNG copy.
        const bytes = image.item.mime === 'image/webp'
          ? await transformImage(image.data, { format:'png' }, (fn, arg) => render(fn, arg, signal))
          : image.data
        images[key] = asUrl(bytes)
        if (image.credit) credits.set(key, image.credit)
      }
      if (credits.has(key)) {
        const field = change.op === 'add' ? change.slideData : change
        field.credit = credits.get(key)
      }
      size += images[key].length
      if (size > 64 * 1024 * 1024) throw Error('Слишком много изображений. Уменьшите их размер.')
    }
    const data = await officeTask({
      action: file ? 'edit' : 'create', data: file?.data,
      payload: file ? changes : { slides: changes, theme: payload.theme }, images,
    }, signal)
    const name = file ? path.parse(file.item.name).name.replace(/-копия$/, '').slice(0, 100) + '-копия.pptx' : 'Презентация.pptx'
    return library.put(name, data, file?.item.id, signal)
  }
  async function illustrateDeck(result, aliases, generator, signal) {
    const targets = []
    for (const change of result.slides || result.operations) {
      const field = change?.op === 'add' ? change.slideData : change
      if (!field || field.imagePrompt === undefined) continue
      if (!generator || field.image != null ||
          (result.operations && !['image','replaceImage','add'].includes(change.op)))
        throw Error('Для новых иллюстраций включите генерацию в задании и выберите модель в студии')
      const prompt = inputText(field.imagePrompt)
      if (prompt.length > 1000 || /[\p{Cf}\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(prompt))
        throw Error('Описание иллюстрации должно быть не длиннее 1000 знаков без скрытых символов')
      targets.push({ field, prompt })
    }
    if (targets.length > 4) throw Error('За один запрос можно создать до 4 иллюстраций')
    for (const { field, prompt } of targets) {
      const item = await imageService('generate', generator, null, prompt, signal)
      const alias = indexName('generated', aliases.size)
      aliases.set(alias, item.id)
      field.image = alias
      delete field.imagePrompt
    }
  }
  async function inputs(kind, file, photos, prompt, signal) {
    const aliases = new Map()
    const images = photos.map((item, i) => {
      if (item.kind !== 'image') throw Error('Добавьте только иллюстрации')
      const alias = indexName('image', i)
      aliases.set(alias, item.id)
      return { alias, width:item.width, height:item.height }
    })
    const payload = { task: prompt, images }
    if (kind === 'transform') {
      payload.image = { width:file.item.width, height:file.item.height, mime:file.item.mime }
    } else if (kind === 'edit') {
      payload.slides = await officeTask({action:'outline',data:file.data},signal)
    }
    const info = {
      purpose: kind === 'create' || kind === 'edit' ? 'Подготовка презентации с иллюстрациями' :
        kind === 'transform' ? 'План правки изображения' : 'Подготовка описания изображения',
      data: 'Задание' + (kind === 'edit' ? ' и тексты слайдов' : '') +
        (file ? ' (' + file.item.name + ')' : '') +
        (images.length || kind === 'transform' ? ', размеры изображений без самих картинок' : ''),
      prompt,
    }
    return { kind, file, payload, aliases, info }
  }
  const runFlow = createFlow({
    accounts, consent, askAlice, searchImages, localEditor, selected, transform, makeDeck, imageResult,
    draw: (spec, prompt, file, signal) => imageService('draw', spec, file, prompt, signal),
    askConnected: (spec, messages, info, signal) =>
      withModel(spec, info, signal, p => ask(p, messages, signal)),
    async prepare({ id, mode, images = [], prompt }, signal) {
      limitFiles(images)
      if (mode === 'image' && images.length) throw Error('Выберите одно исходное изображение')
      const file = id ? await selected(id, mode === 'deck' ? 'pptx' : 'image') : null
      const kind = mode === 'deck' ? file ? 'edit' : 'create' : file ? 'transform' : 'image'
      const photos = await Promise.all(images.map(library.describe))
      return inputs(kind, file, photos, inputText(prompt), signal)
    },
  })
  async function plan(spec, file, photos, prompt, signal, allowAnswer) {
    const kind = file ? file.item.kind === 'image' ? 'transform' : 'edit' : 'create'
    const { aliases, payload, info } = await inputs(kind, file, photos, prompt, signal)
    const illustrate = spec.illustrate === true && kind !== 'transform'
    if (illustrate && !spec.generate?.profile)
      throw Error('Для иллюстраций выберите модель генерации в настройках студии или прикрепите готовые картинки')
    const messages = planMessages(kind, payload, allowAnswer, illustrate)
    const reply = await withModel(spec, info, signal, p => ask(p, messages, signal))
    signal.throwIfAborted()
    const result = parsePlan(reply, kind, allowAnswer)
    if (result.answer) return { text: result.answer }
    if (kind !== 'transform')
      await illustrateDeck(result, aliases, illustrate && spec.generate, signal)
    const item = kind === 'transform'
      ? await transform(file, result.options, signal)
      : await makeDeck(file, result, aliases, signal)
    return { item, text: 'Подготовлена новая версия «' + item.name + '». Откройте её для проверки и сохранения.' }
  }
  async function save(file, format, signal) {
    if (format && (format !== 'pdf' || file.item.kind !== 'pptx')) throw Error('Экспорт недоступен')
    const ext = format || (file.item.mime === 'image/jpeg' ? 'jpeg' : extension(file.item.name))
    const name = format ? path.parse(file.item.name).name + '.pdf' : path.basename(file.item.name)
    const target = await selectSave({ name, ext })
    if (!target) return false
    signal.throwIfAborted()
    const bytes = format
      ? await pdf(await officeTask({action:'pdf',data:file.data},signal),signal)
      : file.data
    signal.throwIfAborted()
    return exportCopy(target, bytes, ext, confirmReplace)
  }
  async function importItems(input, signal, localPaths = false) {
    limitFiles(input)
    const items = []
    try {
      for (const file of input) {
        signal.throwIfAborted()
        if (localPaths) items.push(await library.importFile(file, signal))
        else {
          if (!(file?.data instanceof Uint8Array)) throw Error('Не удалось прочитать вложение')
          items.push(await library.put(file.name, Buffer.from(file.data), undefined, signal))
        }
      }
      return items
    } catch (e) {
      for (const item of items) await library.forget(item.id).catch(() => {})
      throw e
    }
  }
  async function perform(args, signal) {
    const { action, id } = args
    if (['compose','search','more','choicePage','apply','applyRecolor','applyEditor','discard'].includes(action)) return runFlow(args, signal)
    if (action === 'pick') return importItems(await pick(), signal, true)
    if (action === 'import') return importItems(args.files, signal)
    if (action === 'forget') return library.forget(id)
    if (action === 'create') return makeDeck(null, args, null, signal)
    if (action === 'chat') {
      const ids = args.ids || []
      limitFiles(ids)
      // A deck planner needs dimensions only. Read and verify pixels lazily
      // when a selected alias is actually embedded or sent with consent.
      const docs = await Promise.all(ids.map(library.describe))
      const decks = docs.filter(item => item.kind === 'pptx')
      const photos = docs.filter(item => item.kind === 'image')
      const prompt = inputText(args.prompt)
      if (decks.length > 1) throw Error('Выберите одну исходную презентацию за раз')
      if (args.mode === 'vision' || args.mode === 'image') {
        if (decks.length || photos.length > 1) throw Error('Для этой операции выберите одну картинку')
        const analyze = args.mode === 'vision'
        const profile = analyze ? args.vision?.profile ? args.vision : args : args.generate
        if (!profile?.profile) throw Error('В студии выберите подключение и модель генерации изображений')
        const image = photos.length ? await selected(photos[0].id, 'image') : null
        const value = await imageService(analyze ? 'vision' : 'generate', profile, image, prompt, signal)
        return analyze ? { text:value } : { item:value, text:'Изображение готово. Откройте его для проверки и сохранения.' }
      }
      if (args.mode === 'transform' && (photos.length !== 1 || decks.length))
        throw Error('Для правки выберите одну картинку')
      if (!['deck','transform'].includes(args.mode)) throw Error('Выберите операцию студии')
      const source = args.mode === 'transform' ? photos[0] : decks[0]
      return plan(args, source ? await selected(source.id) : null,
        args.mode === 'transform' ? [] : photos, prompt, signal, true)
    }
    const file = id ? await selected(id) : null
    if (action === 'generate' || action === 'vision')
      return imageService(action, args, file, inputText(args.prompt), signal)
    if (action === 'plan') {
      const ids = args.images || []
      limitFiles(ids)
      const photos = await Promise.all(ids.map(library.describe))
      return (await plan(args, file, photos, inputText(args.prompt), signal, false)).item
    }
    if (!file) throw Error('Выберите документ')
    if (action === 'transform') return transform(file, args.options, signal)
    if (action === 'edit') return makeDeck(file, args, null, signal)
    if (action === 'save') return save(file, args.format, signal)
    if (action === 'preview') return file.item.kind === 'image' ? {dataUrl:asUrl(file.data), ...(file.credit ? {credit:file.credit} : {})} :
      officeTask({action:'preview',data:file.data,slide:args.slide ?? 0},signal)
    throw Error('Неизвестная операция студии')
  }
  function stop() {
    current?.abort()
    return !!current
  }
  async function request(args) {
    if (args?.action === 'cancel') return stop()
    if (args?.action === 'list') return library.list()
    if (current) throw Error('Дождитесь завершения операции студии')
    const timeout = runFlow.usesLocalEditor(args) ? 3600000 : 300000
    const controller = current = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])
    try {
      const value = await perform(args, signal)
      signal.throwIfAborted()
      return value
    } catch (e) {
      if (signal.aborted) throw Error(controller.signal.aborted ? 'Остановлено' : 'Истекло время операции')
      throw e
    } finally { current = null }
  }
  return { request, stop, get busy() { return !!current },
    importFile: file => library.importFile(file) }
}
module.exports = { createStudio, supportsMedia }

'use strict'
;(() => {
  // The same schematic renderer is used by Studio and the offline PDF export.
  // It only consumes the inspected slide; loading arbitrary image URLs is forbidden.
  function previewFont(ctx, element, width, height, desired) {
    // Match PowerPoint's shrink-to-fit for short text. An estimated character
    // count misses word breaks and the different widths of Cyrillic letters.
    if (element.text.length > 420) return desired
    const paragraphs = element.text.split(/\r?\n/).map(line => line.split(/\s+/))
    let size = desired
    for (let pass = 0; pass < 9; pass++) {
      const padding = Math.min(width * .04, size * .16)
      const available = width - 2 * padding
      ctx.font = (element.bold ? 'bold ' : '') + size + 'px Arial, sans-serif'
      let lines = 0, fits = true
      for (const words of paragraphs) {
        let line = ''
        lines++
        for (const word of words) {
          const next = line ? line + ' ' + word : word
          if (ctx.measureText(next).width <= available) line = next
          else {
            if (ctx.measureText(word).width > available) { fits = false; break }
            line = word
            lines++
          }
        }
        if (!fits) break
      }
      if (fits && padding + size * (1 + (lines - 1) * 1.18) <= height) break
      size = Math.max(1, size * .92)
    }
    return size
  }

  async function drawStudioSlide(canvas, preview) {
    const ctx = canvas.getContext('2d')
    const width = canvas.width, height = canvas.height
    const points = Number(preview.height) > 0 ? Number(preview.height) * 72 : 540
    const color = (value, fallback) => typeof value === 'string' && /^(?:#)?[\da-f]{6}$/i.test(value)
      ? '#' + value.replace(/^#/, '') : fallback
    const slide = preview.slide || {}
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    const elements = slide.elements?.length ? slide.elements : [
      { type: 'text', x: .07, y: .07, w: .86, h: .15, text: slide.title, fontSize: 32, bold: true },
      { type: 'text', x: .07, y: .24, w: .86, h: .68, text: (slide.texts || []).filter(t => t !== slide.title).join('\n'), fontSize: 20 },
    ]
    for (const element of elements) {
      const x = Number(element.x) * width, y = Number(element.y) * height
      const w = Number(element.w) * width, h = Number(element.h) * height
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue
      if (element.type === 'rect') {
        ctx.fillStyle = color(element.fill, '#dddddd')
        ctx.fillRect(x, y, w, h)
      } else if (element.type === 'image' && /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,[a-z0-9+/=]+$/i.test(element.dataUrl || '')) {
        const image = new Image()
        const loaded = await new Promise(resolve => {
          image.onload = () => resolve(true)
          image.onerror = () => resolve(false)
          image.src = element.dataUrl
        })
        if (loaded) ctx.drawImage(image, x, y, w, h)
      } else if (element.type === 'text' && element.text) {
        ctx.save()
        const font = previewFont(ctx, element, w, h, Math.max(1, (Number(element.fontSize) || 20) * height / points))
        const lineHeight = font * 1.18
        const padding = Math.min(w * .04, font * .16)
        const maxWidth = w - padding * 2
        let top = y + padding
        const lastTop = y + h - font
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        if (element.fill) {
          ctx.fillStyle = color(element.fill, '#ffffff')
          ctx.fillRect(x, y, w, h)
        }
        ctx.fillStyle = color(element.color, '#222222')
        ctx.font = `${element.bold ? 'bold ' : ''}${font}px Arial, sans-serif`
        ctx.textBaseline = 'top'
        const print = text => {
          if (top <= lastTop) ctx.fillText(text, x + padding, top)
          top += lineHeight
        }
        for (const paragraph of String(element.text).split(/\r?\n/)) {
          let line = ''
          for (const word of paragraph.split(/\s+/)) {
            if (top > lastTop) break
            if (line && ctx.measureText(`${line} ${word}`).width > maxWidth) {
              print(line)
              line = ''
            }
            if (ctx.measureText(word).width > maxWidth) {
              for (const letter of word) {
                if (line && ctx.measureText(line + letter).width > maxWidth) {
                  print(line)
                  line = ''
                }
                if (top > lastTop) break
                line += letter
              }
            } else line += (line ? ' ' : '') + word
          }
          if (top > lastTop) break
          print(line)
        }
        ctx.restore()
      }
    }
  }

  const items = new Map()
  const imageSources = new Map()
  const maxPromptLength = 32000
  const maxAttachments = 8
  const maxSearchQueryLength = 100
  const modes = { deck: { label: 'Презентации', kind: 'pptx' }, image: { label: 'Изображения', kind: 'image' } }
  const conversations = Object.fromEntries(Object.keys(modes).map(key => [key, {
    id: '', compareId: '', slide: 0, prompt: '', model: 'alice-free', images: new Set(), messages: [], context: [],
    pending: null,
  }]))
  let ui, mode = 'deck', preview
  let openSerial = 0, previewSerial = 0, previewInFlight = false, previewQueue = Promise.resolve(), activeJob = null

  const thread = () => conversations[mode]
  const current = () => items.get(thread().id)
  const modeOf = item => item.kind === 'image' ? 'image' : 'deck'
  const targetInUse = id => Object.values(conversations).some(({ pending }) =>
    pending && (pending.id === id || pending.images.includes(id)))
  const isImageData = value => typeof value === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(value)

  function make(tag, className = '', text) {
    const element = document.createElement(tag)
    if (className) element.className = className
    if (text !== undefined) element.textContent = text
    return element
  }
  function button(id, label, action, className = '') {
    const b = make('button', className, label)
    b.id = id
    b.type = 'button'
    b.onclick = action
    return b
  }
  // Native modal focus containment and Escape cancellation keep the board untouched.
  let choicePreview
  function openChoicePreview(options, initial, heading, choose, opener) {
    if (!choicePreview) {
      choicePreview = make('dialog', 'stu-choice-preview')
      choicePreview.id = 'stu-choice-preview'
      choicePreview.setAttribute('aria-labelledby', 'stu-choice-preview-title')
      ui.dialog.append(choicePreview)
    }
    const dialog = choicePreview
    const scroll = ui.board.scrollTop
    const close = () => {
      dialog.close()
      dialog.oncancel = dialog.onkeydown = null
      dialog.replaceChildren()
      opener.focus({ preventScroll: true })
      ui.board.scrollTop = scroll
    }
    let position = initial
    const title = make('h3')
    title.id = 'stu-choice-preview-title'
    title.textContent = heading
    const photo = make('img')
    photo.id = 'stu-choice-preview-image'
    const caption = make('p')
    caption.id = 'stu-choice-preview-position'
    caption.setAttribute('aria-live', 'polite')
    const previous = button('stu-choice-preview-prev', '← Предыдущая', () => move(-1))
    const next = button('stu-choice-preview-next', 'Следующая →', () => move(1))
    const select = button('stu-choice-preview-select', 'Выбрать для слайда', () => { choose(position); close() }, 'stu-primary')
    const dismiss = button('stu-choice-preview-close', 'Закрыть', close)
    function render() {
      const asset = options[position]
      photo.removeAttribute('src')
      photo.hidden = !isImageData(asset.preview)
      if (!photo.hidden) photo.src = asset.preview
      photo.alt = asset.title || 'Изображение'
      caption.textContent = `${position + 1} из ${options.length} · ${asset.title || 'Изображение'}` +
        (photo.hidden ? ' · Превью недоступно' : '')
      previous.disabled = position === 0
      next.disabled = position === options.length - 1
    }
    function move(step) {
      position = Math.max(0, Math.min(options.length - 1, position + step))
      render()
    }
    dialog.replaceChildren(title, photo, caption, controls(previous, next, select, dismiss))
    dialog.oncancel = event => { event.preventDefault(); close() }
    dialog.onkeydown = event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        move(event.key === 'ArrowLeft' ? -1 : 1)
      }
    }
    render()
    dialog.showModal()
    dismiss.focus()
  }
  function controls(...children) {
    const row = make('div', 'stu-controls')
    row.append(...children)
    return row
  }
  function note(text) { return make('p', 'stu-note', text) }
  function label(name, element) {
    const row = make('label', 'stu-field')
    row.append(make('span', '', name), element)
    return row
  }
  function textarea(id, value = '', placeholder = '', rows = 3) {
    const element = make('textarea')
    element.id = id
    element.value = value
    element.placeholder = placeholder
    element.rows = rows
    return element
  }
  function option(value, text) {
    const element = make('option', '', text)
    element.value = value
    return element
  }
  function select(id, choices, value = '') {
    const element = make('select')
    element.id = id
    element.append(...choices.map(([key, text]) => option(key, text)))
    element.value = value
    return element
  }
  function fieldset() { return make('fieldset', 'stu-fieldset') }
  function report(message = '', error = false) {
    ui.status.textContent = message
    ui.status.setAttribute('data-error', String(error))
  }
  function reportError(error) { report(error?.message || String(error), true) }
  function rootOf(item) {
    let id = item.id, parent = item.parentId
    const visited = new Set([id])
    while (parent && !visited.has(parent)) {
      id = parent
      visited.add(id)
      parent = items.get(id)?.parentId
    }
    return id
  }
  function register(item, parent) {
    if (!item || !item.id || !['image', 'pptx'].includes(item.kind)) return false
    const previous = items.get(item.id)
    items.set(item.id, { ...previous, ...item, parentId: item.parentId || previous?.parentId || parent })
    return true
  }
  function versionsFor(item) {
    const root = rootOf(item)
    return [...items.values()].filter(x => rootOf(x) === root)
  }
  function sizeLabel(item) {
    if (item.kind === 'image') return `${item.width} × ${item.height} · ${item.mime?.split('/').at(-1)?.toUpperCase() || 'Изображение'}`
    return `Слайдов — ${item.count || '?'} · PPTX`
  }
  function init() {
    if (ui) return
    const dialog = make('dialog')
    dialog.id = 'dem-studio-dialog'
    dialog.setAttribute('aria-labelledby', 'stu-title')
    const top = make('div', 'stu-top')
    const title = make('div', 'stu-title')
    const heading = make('h2', '', 'Студия')
    heading.id = 'stu-title'
    title.append(heading)
    const tabs = make('div', 'stu-tabs')
    tabs.id = 'stu-tabs'
    tabs.setAttribute('role', 'tablist')
    tabs.setAttribute('aria-label', 'Тип документа')
    for (const [key, config] of Object.entries(modes)) {
      const tab = button('stu-tab-' + key, config.label, () => switchMode(key))
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-controls', 'stu-workspace')
      tab.addEventListener('keydown', event => {
        if (activeJob || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const next = event.key === 'Home' ? 'deck' : event.key === 'End' ? 'image' : mode === 'deck' ? 'image' : 'deck'
        switchMode(next)
        tabs.children[next === 'deck' ? 0 : 1].focus()
      })
      tabs.append(tab)
    }
    const pick = button('stu-pick', 'Открыть файл', pickItems, 'stu-border')
    const close = button('stu-close', 'Закрыть', closeDialog)
    top.append(title, tabs, controls(pick, close))

    const workspace = make('div', 'stu-workspace')
    workspace.id = 'stu-workspace'
    workspace.setAttribute('role', 'tabpanel')
    const library = make('section', 'stu-library')
    const documents = make('div', 'stu-document-list')
    const versions = make('div', 'stu-version-list')
    const libraryFields = fieldset()
    libraryFields.append(make('h3', '', 'Документы'), documents, make('h3', '', 'Версии'), versions)
    library.append(libraryFields)
    const center = make('section', 'stu-center')
    const file = make('div', 'stu-file')
    const gallery = make('div', 'stu-gallery')
    const previewFields = fieldset()
    const previewBar = make('div', 'stu-preview-bar')
    const back = button('stu-back', '‹', () => navigate(-1), 'stu-border')
    back.setAttribute('aria-label', 'Предыдущий слайд')
    const count = make('span', 'stu-count')
    count.id = 'stu-count'
    const next = button('stu-next', '›', () => navigate(1), 'stu-border')
    next.setAttribute('aria-label', 'Следующий слайд')
    const pageControls = controls(back, count, next)
    const compare = select('stu-compare', [['', 'Без сравнения']])
    compare.setAttribute('aria-label', 'Сравнить с версией')
    compare.onchange = () => { thread().compareId = compare.value; return refreshPreview() }
    const compareWrap = label('Сравнить с', compare)
    previewBar.append(pageControls, compareWrap)
    const actions = make('div', 'stu-doc-actions')
    const save = button('stu-save', 'Сохранить', () => saveCurrent(), 'stu-primary')
    const pdf = button('stu-pdf', 'Экспорт PDF', () => saveCurrent('pdf'), 'stu-border')
    const attach = button('stu-attach', 'Прикрепить к чату', attachCurrent, 'stu-border')
    const forget = button('stu-forget', 'Удалить из студии', forgetCurrent, 'stu-danger')
    actions.append(save, pdf, attach, forget)
    previewFields.append(previewBar, actions)
    center.append(file, gallery, previewFields)

    const editor = make('section', 'stu-editor')
    const editorFields = fieldset()
    editorFields.className += ' stu-editor-fields'
    editor.append(editorFields)
    const board = fieldset()
    board.id = 'stu-choice-board'
    workspace.append(library, center, board, editor)
    const bottom = make('div', 'stu-bottom')
    const status = make('div', 'stu-status')
    status.id = 'stu-status'
    status.setAttribute('role', 'status')
    status.setAttribute('aria-live', 'polite')
    const cancel = button('stu-cancel', 'Остановить', cancelJob, 'stu-border')
    bottom.append(status, cancel)
    dialog.append(top, workspace, bottom)
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeDialog() })
    document.body.append(dialog)
    ui = { dialog, workspace, board, pick, close, libraryFields, documents, versions,
      file, gallery, previewFields, pageControls, back, count, next, compare, compareWrap, actions,
      save, pdf, attach, forget, tabs, editorFields, status, cancel }
    showSelection()
  }

  async function open(incoming = [], conversation) {
    init()
    if (activeJob) return
    const shortcut = !incoming.length && !conversation?.response && Object.hasOwn(modes, conversation?.mode)
    if (shortcut) mode = conversation.mode
    // Do not display or submit the previous session's document while the
    // library is loading. Keep a search in progress tied to its source.
    if (!ui.dialog.open || (!incoming.length && !conversation?.response)) {
      report()
      for (const chat of Object.values(conversations)) resetDocument(chat)
      if (shortcut || !thread().pending) showSelection()
    }
    if (!ui.dialog.open) ui.dialog.showModal()
    const serial = ++openSerial
    try {
      const list = await dem.studio({ action: 'list' })
      if (serial !== openSerial) return
      if (!Array.isArray(list)) throw Error('Не удалось получить список документов')
      // Chat history contains descriptors, so check the live registry before opening.
      items.clear()
      for (const item of [...list].sort((a, b) => a.created - b.created)) register(item)
    } catch (error) {
      if (serial !== openSerial) return
      reportError(error)
      return showSelection()
    }
    if (activeJob) { renderLibrary(); return }
    for (const saved of Object.values(conversations)) {
      if (saved.id && !items.has(saved.id) && !saved.pending) {
        resetDocument(saved)
      }
      if (!items.has(saved.compareId)) saved.compareId = ''
      addImageAttachments(saved, [])
    }
    const available = incoming.map(item => items.get(item.id)).filter(Boolean)
    const unavailable = available.length !== incoming.length
    if (conversation?.response && Object.hasOwn(modes, conversation.mode)) {
      mode = conversation.mode
      const chat = thread()
      const source = incoming.find(item => item.kind === modes[mode].kind)
      chat.pending = null
      setDocument(source?.id || '')
      if (mode === 'deck') {
        chat.images.clear()
        addImageAttachments(chat, available)
      }
      if (conversation.profile && conversation.model) chat.model = modelKey(conversation.profile, conversation.model)
      if (conversation.prompt) chat.messages.push({ role: 'user', text: conversation.prompt })
      await receiveResponse(conversation.response, {
        action: 'compose', id: source?.id, prompt: conversation.prompt, fromChat: true,
        targetName: items.get(source?.id)?.name || source?.name, images: [...chat.images],
      })
    } else if (available.length) {
      const first = available[0]
      await selectDocument(first.id)
      if (first.kind === 'pptx' && !thread().pending) {
        addImageAttachments(thread(), available)
        renderEditor()
      }
    } else {
      if (unavailable) resetDocument(thread())
      await showSelection()
    }
    if (unavailable && serial === openSerial) report('Выбранный документ удалён из студии или недоступен. Откройте исходный файл заново.', true)
  }
  function addImageAttachments(chat, imported) {
    for (const id of chat.images) {
      if (!items.has(id)) {
        chat.images.delete(id)
        chat.context = []
      }
    }
    for (const item of imported) {
      if (chat.images.size >= maxAttachments) break
      if (item.kind === 'image' && !chat.images.has(item.id)) {
        chat.images.add(item.id)
        chat.context = []
      }
    }
  }
  function closeDialog() {
    if (activeJob) return
    ++openSerial
    ++previewSerial
    ui.dialog.close()
    if (previewInFlight) Promise.resolve(dem.studio({ action: 'cancel' })).catch(() => {})
  }
  function setDocument(id, keepSlide = false) {
    const chat = thread()
    if (id !== chat.id) chat.context = []
    chat.id = id
    chat.slide = keepSlide ? Math.min(chat.slide, Math.max(0, (current()?.count || 1) - 1)) : 0
    chat.compareId = ''
  }
  async function selectDocument(id, keepSlide = false) {
    const item = items.get(id)
    if (!item) return
    mode = modeOf(item)
    if (thread().pending) {
      await showSelection()
      if (id !== thread().id) report('Завершите или отклоните текущее предложение поиска, чтобы открыть другой файл.', true)
      return
    }
    setDocument(id, keepSlide)
    return showSelection()
  }
  function resetDocument(chat) {
    if (chat.pending) return
    chat.id = ''
    chat.compareId = ''
    chat.slide = 0
    chat.messages = []
    chat.context = []
    chat.prompt = ''
    chat.images.clear()
  }
  function switchMode(nextMode) {
    if (activeJob || mode === nextMode) return
    mode = nextMode
    report()
    return showSelection()
  }
  function showSelection() {
    preview = null
    for (const tab of ui.tabs.children) {
      const selected = tab.id === 'stu-tab-' + mode
      tab.setAttribute('aria-selected', String(selected))
      tab.tabIndex = selected ? 0 : -1
    }
    ui.workspace.setAttribute('aria-labelledby', 'stu-tab-' + mode)
    renderLibrary()
    renderFile()
    renderEditor()
    return refreshPreview()
  }
  function renderLibrary() {
    const groups = new Map()
    for (const item of items.values()) {
      if (item.kind !== modes[mode].kind) continue
      const root = rootOf(item)
      if (!groups.has(root)) groups.set(root, [])
      groups.get(root).push(item)
    }
    ui.documents.replaceChildren()
    const chosen = current()
    for (const [root, versions] of groups) {
      const original = items.get(root) || versions[0]
      const entry = button('stu-doc-' + root, '', () => selectDocument(versions.at(-1).id), 'stu-list-button')
      entry.append(make('span', '', original.name), make('small', '', `${original.kind === 'pptx' ? 'PPTX' : 'Изображение'} · ${versions.length} верс.`))
      entry.setAttribute('aria-pressed', String(!!chosen && rootOf(chosen) === root))
      ui.documents.append(entry)
    }
    if (!groups.size) ui.documents.append(note(mode === 'deck' ? 'Здесь будут ваши PPTX.' : 'Здесь будут ваши изображения.'))
    ui.versions.replaceChildren()
    if (!chosen) { ui.versions.append(note('Выберите документ.')); return }
    versionsFor(chosen).forEach((item, index) => {
      const entry = button('stu-version-' + item.id, '', () => selectDocument(item.id, true), 'stu-list-button')
      const versionLabel = item.parentId ? `Версия ${index + 1}` : 'Исходная версия'
      entry.append(make('span', '', versionLabel), make('small', '', item.name))
      entry.setAttribute('aria-pressed', String(item.id === chosen.id))
      ui.versions.append(entry)
    })
  }
  function renderFile() {
    const item = current()
    ui.file.replaceChildren(make('h3', '', item?.name || 'Предпросмотр'))
    if (item) ui.file.append(make('small', '', sizeLabel(item)))
    ui.actions.hidden = !item
    ui.pdf.hidden = item?.kind !== 'pptx'
    ui.attach.hidden = !item || typeof window.demStudioAttach !== 'function'
    ui.compareWrap.hidden = !item || versionsFor(item).length < 2
    ui.compare.replaceChildren(option('', 'Без сравнения'))
    if (item) for (const [index, version] of versionsFor(item).entries()) {
      if (version.id !== item.id && version.kind === item.kind)
        ui.compare.append(option(version.id, (version.parentId ? `Версия ${index + 1}` : 'Исходная версия') + ` · ${version.name}`))
    }
    ui.compare.value = thread().compareId
    updatePageControls()
  }
  function updatePageControls() {
    const item = current()
    const index = thread().slide
    const count = preview?.count || item?.count || 1
    ui.count.textContent = `Слайд ${index + 1} из ${count}`
    ui.back.disabled = index <= 0
    ui.next.disabled = index >= count - 1
    ui.pageControls.hidden = item?.kind !== 'pptx'
  }
  function navigate(delta) {
    const item = current()
    if (activeJob || item?.kind !== 'pptx') return
    const chat = thread()
    chat.slide = Math.max(0, Math.min((preview?.count || item.count || 1) - 1, chat.slide + delta))
    return refreshPreview()
  }
  async function imageOrSlide(item, index) {
    previewInFlight = true
    let result
    try {
      result = await dem.studio({ action: 'preview', id: item.id, ...(item.kind === 'pptx' ? { slide: index } : {}) })
    } finally { previewInFlight = false }
    let content
    if (item.kind === 'image') {
      if (!isImageData(result?.dataUrl)) throw Error('Неверные данные предпросмотра изображения')
      if (result.credit) imageSources.set(item.id, result.credit)
      content = make('img', 'stu-preview-media')
      content.src = result.dataUrl
      content.alt = item.name
    } else {
      const aspect = Number(result.width) / Number(result.height)
      content = make('canvas', 'stu-preview-media')
      content.height = aspect > 2 ? Math.round(1200 / aspect) : 675
      content.width = Number.isFinite(aspect) && aspect > 0 ? Math.max(1, Math.round(content.height * aspect)) : 1200
      content.setAttribute('aria-label', `Слайд ${index + 1}: ${result.slide?.title || item.name}`)
      await drawStudioSlide(content, result)
    }
    return { result, content }
  }
  function previewCard(title, child, id) {
    const card = make('figure', 'stu-preview-card')
    const caption = make('figcaption', '', title)
    const source = imageSources.get(id)
    if (source) {
      const credit = make('span', 'stu-preview-source', 'Источник: ' + source)
      if (id === thread().id) credit.id = 'stu-preview-source'
      caption.append(credit)
    }
    card.append(child, caption)
    return card
  }
  async function refreshPreview() {
    const serial = ++previewSerial
    preview = null
    const item = current()
    if (!item) {
      const empty = make('div', 'stu-empty')
      empty.append(make('div', 'stu-preview-symbol ' + mode),
        make('p', '', thread().pending?.id ? 'Исходный файл недоступен' : 'Здесь появится результат'))
      ui.gallery.replaceChildren(empty)
      return
    }
    updatePageControls()
    ui.gallery.replaceChildren(note('Загрузка предпросмотра…'))
    const compare = items.get(thread().compareId)
    const index = thread().slide
    // The main process serializes studio operations. Queue previews, coalesce
    // obsolete requests and never allow slow frames to replace a newer page.
    previewQueue = previewQueue.then(async () => {
      if (serial !== previewSerial) return
      try {
        const currentView = await imageOrSlide(item, index)
        if (serial !== previewSerial) return
        preview = currentView.result
        if (item.kind === 'pptx' && preview.count) {
          item.count = preview.count
          updatePageControls()
        }
        ui.gallery.replaceChildren(previewCard(compare ? 'Текущая версия' : item.name, currentView.content, item.id))
        if (compare) {
          try {
            const compareIndex = compare.kind === 'pptx' ? Math.min(index, Math.max(0, (compare.count || 1) - 1)) : 0
            const other = await imageOrSlide(compare, compareIndex)
            if (serial !== previewSerial) return
            ui.gallery.append(previewCard(compare.kind === 'pptx' ? `Для сравнения · слайд ${compareIndex + 1}` : 'Для сравнения', other.content, compare.id))
          } catch (error) {
            if (serial === previewSerial) ui.gallery.append(note(error?.message || String(error)))
          }
        }
      } catch (error) {
        if (serial !== previewSerial) return
        ui.gallery.replaceChildren(note('Предпросмотр недоступен.'))
        reportError(error)
      }
    })
    return previewQueue
  }

  function updateBusy() {
    const busy = !!activeJob
    const pending = !!thread().pending
    for (const el of [ui.close, ui.libraryFields, ui.previewFields, ui.editorFields, ui.board]) el.disabled = busy
    for (const el of ui.tabs.children) el.disabled = busy
    for (const el of [...ui.documents.children, ...ui.versions.children]) {
      if (el.id) el.disabled = busy || pending
    }
    ui.pick.disabled = busy || pending
    ui.forget.disabled = busy || pending || targetInUse(thread().id)
    ui.progress.textContent = activeJob?.progress || ''
    ui.progress.hidden = !activeJob?.progress
    ui.cancel.hidden = !activeJob?.cancelable
    ui.cancel.disabled = !activeJob || activeJob.cancelRequested
  }
  async function perform(message, work, apply, cancelable = false, inDialog = false, localPhoto = false) {
    if (activeJob) return
    const job = activeJob = { cancelable, cancelRequested: false, started: false, progress: inDialog ? message : '' }
    let unsubscribeProgress
    updateBusy()
    report(inDialog ? '' : message)
    try {
      await previewQueue
      if (job.cancelRequested) { report('Остановлено'); return false }
      job.started = true
      if (localPhoto && typeof dem.onLocalPhotoProgress === 'function') {
        unsubscribeProgress = dem.onLocalPhotoProgress(status => {
          if (activeJob !== job || !job.cancelable || job.cancelRequested || typeof status !== 'string' || !status.trim()) return
          job.progress = status
          updateBusy()
        })
      }
      const result = await work()
      // A completed replacement has already rotated the draft token in main.
      // A stop arriving during IPC delivery must not strand the other picks.
      if (job.cancelRequested && !result?.replacement) { report('Остановлено'); return false }
      job.cancelable = false
      job.progress = ''
      updateBusy()
      const completion = await apply(result)
      if (completion !== undefined) report(completion)
      return true
    } catch (error) {
      if (job.cancelRequested) report('Остановлено')
      else reportError(error)
      return false
    } finally {
      if (typeof unsubscribeProgress === 'function') unsubscribeProgress()
      activeJob = null
      updateBusy()
    }
  }
  async function cancelJob() {
    if (!activeJob?.cancelable || activeJob.cancelRequested) return
    const job = activeJob
    job.cancelRequested = true
    updateBusy()
    report('Запрос остановки…')
    if (!job.started && !previewInFlight) return
    try { await dem.studio({ action: 'cancel' }) }
    catch (error) {
      if (activeJob === job) { job.cancelRequested = false; updateBusy(); reportError(error) }
    }
  }
  async function acceptImports(results) {
    for (const item of results || []) register(item)
    const first = results?.find(item => !conversations[modeOf(item)].pending)
    if (first) {
      await selectDocument(first.id)
      if (mode === 'deck') addImageAttachments(thread(), results)
      renderEditor()
      return 'Файлы открыты'
    }
    return results?.length ? 'Файлы добавлены в библиотеку. Завершите поиск, чтобы открыть их.' : ''
  }
  function pickItems() {
    if (thread().pending) return
    return perform('Выбор файла…', () => dem.studio({ action: 'pick' }), acceptImports)
  }
  function importFiles(files) {
    init()
    if (!ui.dialog.open) ui.dialog.showModal()
    if (activeJob) { report('Сначала завершите текущую операцию.', true); return }
    if (thread().pending) { report('Завершите или отклоните текущее предложение поиска, чтобы открыть другой файл.', true); return }
    // Drop/paste uses the same queue and progress controls as native file pick.
    return perform('Импорт файлов…', () => dem.studio({ action: 'import', files }), acceptImports, true)
  }
  function saveCurrent(format) {
    if (!current()) return
    const request = { action: 'save', id: thread().id, ...(format ? { format } : {}) }
    return perform('Сохранение…', () => dem.studio(request), result => result ? 'Документ сохранён' : 'Сохранение отменено', true)
  }
  async function attachCurrent() {
    if (activeJob || !current() || !window.demStudioAttach) return
    try {
      const result = await window.demStudioAttach(current())
      if (result !== false) closeDialog()
    } catch (error) { reportError(error) }
  }
  function forgetCurrent() {
    if (activeJob || !current() || thread().pending || targetInUse(thread().id)) return
    if (!confirm('Удалить выбранную версию из студии? Исходный файл на диске пользователя сохранится.')) return
    const id = thread().id, alternatives = versionsFor(current()).filter(item => item.id !== id)
    return perform('Удаление…', () => dem.studio({ action: 'forget', id }), async result => {
      if (!result) return 'Версия не удалена'
      items.delete(id)
      imageSources.delete(id)
      for (const chat of Object.values(conversations)) addImageAttachments(chat, [])
      const next = alternatives.at(-1)
      if (next) await selectDocument(next.id)
      else { resetDocument(thread()); await showSelection() }
      return 'Версия удалена из студии'
    })
  }

  function modelKey(profile, model) {
    return profile === 'alice-free' && model === 'alice-free' ? 'alice-free' : JSON.stringify([profile, model])
  }

  const localPhotoHelp = 'При первой установке DEM скачает около 5 ГБ после подтверждения. Фото обрабатывается локально. Пишите по-русски или по-английски.'
  const localPhotoWaiting = 'FLUX.2 klein: загрузка модели или обработка фото… Это может занять несколько минут. Можно отменить.'

  function modelPicker(chat) {
    const model = select('stu-compose-model', [['alice-free', 'Алиса AI']], 'alice-free')
    const catalog = new Map([['alice-free', { profile: 'alice-free', model: 'alice-free' }]])
    if (dem.localPhotoEditor === true && mode === 'image' && current()?.kind === 'image') {
      const key = modelKey('dem-flux', 'flux2-klein-4b')
      catalog.set(key, { profile: 'dem-flux', model: 'flux2-klein-4b' })
      model.append(option(key, 'FLUX.2 klein 4B · локально'))
    }
    for (const p of typeof profiles === 'undefined' ? [] : profiles) {
      if (!p.id || p.id === 'dem-flux' || p.signedOut || p.planDisabled) continue
      const names = new Set([...(Array.isArray(p.models) ? p.models : []), p.model]
        .filter(name => typeof name === 'string' && name.trim()))
      if (!names.size) continue
      const group = make('optgroup')
      group.label = p.name || p.id
      for (const name of names) {
        const key = modelKey(p.id, name)
        catalog.set(key, { profile: p.id, model: name })
        group.append(option(key, p.labels?.[name] || name))
      }
      model.append(group)
    }
    model.value = catalog.has(chat.model) ? chat.model : 'alice-free'
    const help = note(localPhotoHelp)
    help.id = 'stu-local-photo-help'
    help.hidden = catalog.get(model.value)?.profile !== 'dem-flux'
    model.onchange = () => {
      chat.model = model.value
      help.hidden = catalog.get(model.value)?.profile !== 'dem-flux'
    }
    model.disabled = !!chat.pending
    model.setAttribute('aria-label', 'Модель')
    return { model, catalog, help }
  }

  function renderAttachments(chat) {
    const images = [...items.values()].filter(item => item.kind === 'image')
    const picker = make('details', 'stu-media-picker')
    picker.id = 'stu-compose-images'
    const title = make('summary')
    const checkboxes = []
    const refreshChoices = () => {
      const count = images.filter(item => chat.images.has(item.id)).length
      title.textContent = count ? `Иллюстрации · ${count}/${maxAttachments}` : 'Добавить иллюстрации'
      for (const toggle of checkboxes)
        toggle.disabled = !!chat.pending || (count >= maxAttachments && !toggle.checked)
    }
    picker.append(title)
    if (!images.length) picker.append(note('Откройте изображения, чтобы выбрать их из библиотеки.'))
    else {
      const list = make('div', 'stu-media-list')
      for (const [index, item] of images.entries()) {
        const toggle = make('input')
        toggle.id = 'stu-media-' + index
        toggle.type = 'checkbox'
        toggle.checked = chat.images.has(item.id)
        checkboxes.push(toggle)
        toggle.onchange = () => {
          if (toggle.checked) chat.images.add(item.id)
          else chat.images.delete(item.id)
          chat.context = []
          refreshChoices()
        }
        const row = make('label')
        row.append(toggle, make('span', '', item.name))
        list.append(row)
      }
      picker.append(list)
    }
    refreshChoices()
    return picker
  }

  function renderEditor() {
    const chat = thread()
    const panel = make('div', 'stu-chat')
    panel.setAttribute('aria-label', 'Диалог об изменениях')
    const header = make('div', 'stu-chat-header')
    const heading = make('div', 'stu-chat-heading')
    const mark = make('span', 'stu-chat-mark', '✦')
    mark.setAttribute('aria-hidden', 'true')
    heading.append(mark, make('h3', '', 'Диалог с ИИ'))
    const progress = make('small', 'stu-chat-progress')
    progress.id = 'stu-progress'
    progress.setAttribute('role', 'status')
    heading.append(progress)
    header.append(heading)
    if (chat.pending) {
      const { id, targetName } = chat.pending
      const target = make('p', 'stu-search-target', id
        ? 'Для файла «' + (targetName || 'Недоступный файл') + '»'
        : mode === 'deck' ? 'Новая презентация' : 'Новое изображение')
      target.id = 'stu-search-target'
      target.title = target.textContent
      header.append(target)
    }
    const log = make('div', 'stu-conversation')
    log.id = 'stu-conversation'
    log.setAttribute('role', 'log')
    log.setAttribute('aria-label', 'Переписка')
    log.tabIndex = 0
    const item = current()
    const introduction = mode === 'deck'
      ? 'Опишите тему, аудиторию и число слайдов или скажите, что изменить в открытом PPTX.'
      : 'Опишите нужное изображение или скажите, что изменить в открытом файле.'
    if (!chat.messages.length) log.append(make('p', 'stu-intro', introduction))
    let scrollAnchor
    for (const message of chat.messages) {
      const bubble = make('p', 'stu-bubble stu-' + message.role, message.text)
      log.append(bubble)
      if (message.role === 'assistant' || message.role === 'notice') scrollAnchor = bubble
      if (message.sources?.length) {
        const details = make('details', 'stu-response-sources')
        details.open = false
        const list = make('ul')
        list.append(...message.sources.map(source => make('li', '', source)))
        details.append(make('summary', '', 'Источники изображений'), list)
        log.append(details)
      }
    }
    const choosing = !!chat.pending?.groups
    ui.board.setAttribute('data-mode', mode)
    ui.board.setAttribute('aria-label', mode === 'deck' ? 'Варианты иллюстраций по слайдам' : 'Варианты изображений')
    ui.workspace.setAttribute('data-choosing', String(choosing))
    ui.board.hidden = !choosing
    ui.board.replaceChildren()
    const pending = chat.pending && renderPending(chat.pending)
    if (pending && !choosing) log.append(pending)
    const last = chat.messages.at(-1)
    if (!chat.pending && last?.role === 'assistant' && last.shareable)
      log.append(button('stu-send-analysis', 'Вставить текст в чат', () => sendText(last.text), 'stu-share'))
    const composer = make('form', 'stu-composer')
    const prompt = textarea('stu-compose-prompt', chat.prompt, item ? 'Что изменить?' : 'Опишите, что нужно создать…')
    prompt.maxLength = maxPromptLength
    prompt.setAttribute('aria-label', 'Задание для ИИ')
    prompt.oninput = () => { chat.prompt = prompt.value }
    prompt.disabled = !!chat.pending
    const submit = () => {
      if (activeJob || chat.pending) return
      const selection = catalog.get(model.value)
      if (!selection || !prompt.value.trim()) { prompt.focus(); return }
      chat.model = model.value
      return compose(prompt.value.trim(), selection)
    }
    const { model, catalog, help } = modelPicker(chat)
    const send = button('stu-compose-send', 'Отправить', submit, 'stu-primary')
    send.disabled = !!chat.pending
    composer.addEventListener('submit', event => { event.preventDefault(); submit() })
    prompt.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.repeat || event.isComposing) return
      event.preventDefault()
      submit()
    })
    if (item && !chat.pending) {
      const source = make('div', 'stu-source', item.name)
      source.setAttribute('aria-label', `Исходный файл: ${item.name}`)
      composer.append(source)
    }
    composer.append(prompt)
    if (mode === 'deck') composer.append(renderAttachments(chat))
    const toolbar = make('div', 'stu-composer-toolbar')
    toolbar.append(model, send)
    composer.append(toolbar, help)
    panel.append(header, log, choosing ? pending : composer)
    ui.editorFields.replaceChildren(panel)
    ui.progress = progress
    log.scrollTop = chat.pending && !choosing ? Math.max(0, (scrollAnchor?.offsetTop || 0) - 8) : log.scrollHeight
    updateBusy()
  }

  function sendText(text) {
    if (activeJob) return
    const composer = document.getElementById('prompt')
    if (!composer) return
    composer.value += (composer.value ? '\n\n' : '') + text
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    closeDialog()
    composer.focus()
  }

  function refinementControls(pending, index, refreshRow, more) {
    const editor = make('div', 'stu-search-refinement')
    editor.id = 'stu-search-refinement-' + index
    editor.hidden = true
    const field = make('input')
    field.id = 'stu-search-phrase-' + index
    field.type = 'text'
    field.maxLength = maxSearchQueryLength
    field.autocomplete = 'off'
    field.setAttribute('aria-label', mode === 'deck' ? 'Уточнённая поисковая фраза для слайда ' + (index + 1) : 'Уточнённая поисковая фраза для изображения')
    const error = make('p', 'stu-search-validation')
    error.id = 'stu-search-error-' + index
    error.setAttribute('role', 'status')
    field.setAttribute('aria-describedby', error.id)
    const clearError = () => { error.textContent = ''; field.removeAttribute('aria-invalid') }
    field.oninput = clearError
    function hide() {
      more.disabled = refine.disabled
      editor.hidden = true
      refine.setAttribute('aria-expanded', 'false')
    }
    function closeEditor() {
      if (activeJob) return
      hide()
      refine.focus()
    }
    const submitRefinement = async () => {
      if (activeJob) return
      const query = field.value.trim().replace(/ +/g, ' ')
      if (!validSearchQuery(query)) {
        error.textContent = 'Введите до 100 символов. Подойдут буквы, цифры, пробелы, дефисы и апострофы.'
        field.setAttribute('aria-invalid', 'true')
        field.focus()
        return
      }
      clearError()
      const ok = await refreshImageRow(pending, index, refreshRow, {query})
      if (ok) refine.focus()
      else if (pending === thread().pending) {
        error.textContent = ui.status.textContent
        field.focus()
      }
    }
    const refine = button('stu-search-refine-' + index, 'Уточнить запрос', () => {
      if (activeJob) return
      if (!editor.hidden) return closeEditor()
      field.value = pending.groups[index].query
      clearError()
      more.disabled = true
      editor.hidden = false
      refine.setAttribute('aria-expanded', 'true')
      field.focus()
    }, 'stu-border stu-search-more')
    refine.disabled = more.disabled
    refine.setAttribute('aria-label', 'Уточнить запрос. ' + (pending.groups[index].label || 'Иллюстрация ' + (index + 1)))
    refine.setAttribute('aria-expanded', 'false')
    refine.setAttribute('aria-controls', editor.id)
    field.addEventListener('keydown', event => {
      if (event.isComposing || event.repeat) return
      if (event.key === 'Escape') { event.preventDefault(); closeEditor() }
      if (event.key === 'Enter') { event.preventDefault(); return submitRefinement() }
    })
    editor.append(note('Поиск через «Яндекс Картинки»'), field, controls(
      button('stu-search-submit-' + index, 'Найти ещё 3', submitRefinement, 'stu-primary'),
      button('stu-search-cancel-' + index, 'Отмена', closeEditor, 'stu-border')), error)
    return { refine, editor, hide }
  }

  function renderPending(pending) {
    const block = make('div', 'stu-search-card')
    const targetMissing = pending.id && !items.has(pending.id)
    if (targetMissing) block.append(note('Исходный файл недоступен. Отклоните предложение или откройте файл заново.'))
    if (pending.queries) {
      if (pending.editors?.length && mode === 'image' && pending.id) {
        const editor = select('stu-edit-provider',pending.editors.map(({name,model,local},i)=>[String(i),local ? name : name+' · '+model]),'0')
        const edit = button('stu-edit-photo','Редактировать исходное фото',() =>
          continueSearch('applyEditor',Number(editor.value)), 'stu-primary')
        edit.disabled = !!targetMissing
        const help = note('')
        help.id = 'stu-edit-provider-help'
        editor.onchange = () => {
          help.textContent = pending.editors[Number(editor.value)]?.local === true
            ? localPhotoHelp
            : 'После отдельного подтверждения исходное фото и задание будут отправлены облачному редактору.'
        }
        editor.onchange()
        block.append(label('Редактор изображений',editor),edit,help)
      }
      block.append(make('h4', '', 'Запросы для поиска изображений'))
      const queries = make('div', 'stu-search-queries')
      const error = make('p', 'stu-search-validation')
      error.id = 'stu-search-validation'
      error.setAttribute('role', 'status')
      const fields = pending.queries.map((query, index) => {
        const field = make('input')
        field.id = 'stu-search-query-' + index
        field.type = 'text'
        field.value = query
        field.maxLength = maxSearchQueryLength
        field.setAttribute('aria-label', 'Поисковая фраза ' + (index + 1))
        field.oninput = () => {
          pending.queries[index] = field.value
          error.textContent = ''
          field.removeAttribute('aria-invalid')
        }
        return field
      })
      const search = () => {
        const edited = fields.map(field => field.value.trim())
        const invalid = edited.findIndex(query => !validSearchQuery(query))
        if (invalid !== -1) {
          const field = fields[invalid]
          error.textContent = 'Введите до 100 символов. Подойдут буквы, цифры, пробелы, дефисы и апострофы.'
          field.setAttribute('aria-invalid', 'true')
          field.focus()
          return
        }
        return continueSearch('search', edited)
      }
      queries.append(...fields)
      const find = button('stu-search-confirm', pending.retry ? 'Повторить поиск' : 'Найти в Яндекс Картинках', search, 'stu-primary')
      find.disabled = !!targetMissing
      block.append(queries, error, controls(
        find,
        button('stu-search-decline', 'Отказаться', () => continueSearch('discard'), 'stu-border'),
      ))
    } else {
      const deckChoices = mode === 'deck'
      block.className += ' stu-search-actions'
      const selectedPhoto = deckChoices ? null : make('img')
      if (selectedPhoto) selectedPhoto.id = 'stu-selected-photo'
      const selection = make('p', 'stu-search-selection')
      selection.id = 'stu-search-selection'
      selection.setAttribute('role', 'status')
      const hint = note(deckChoices
        ? 'Выберите по одному изображению в каждом ряду. Самое подходящее — слева.'
        : 'Можно уточнить поиск или запросить ещё три варианта. Ваш выбор сохранится в каждом наборе.')
      hint.id = 'stu-search-hint'
      const downloadHint = note('После подтверждения DEM загрузит оригиналы с сайтов-источников. Превью не вставляется.')
      downloadHint.id = 'stu-download-hint'
      block.append(selection, hint, downloadHint)
      const updateSelection = () => {
        if (!deckChoices) {
          const options = pending.groups[0].options
          const position = options.findIndex(item => item.id === pending.selected[0])
          selection.textContent = position < 0 ? 'Выберите изображение' : `Выбран вариант ${position + 1} из ${options.length}`
          const photo = options[position]
          selectedPhoto.hidden = !isImageData(photo?.preview)
          if (selectedPhoto.hidden) selectedPhoto.removeAttribute('src')
          else {
            selectedPhoto.src = photo.preview
            selectedPhoto.alt = photo.title || 'Выбранное изображение'
          }
          action.disabled = !!targetMissing || position < 0
          return
        }
        const count = pending.groups.filter((group, index) =>
          group.options.some(asset => asset.id === pending.selected[index])).length
        selection.textContent = `Выбрано ${count} из ${pending.groups.length}`
        action.disabled = !!targetMissing || count !== pending.groups.length
      }
      pending.groups.forEach((group, index) => {
        const heading = make('h4', '', group.label || (deckChoices ? `Иллюстрация ${index + 1}` : 'Результаты поиска'))
        heading.id = 'stu-search-group-' + index
        const row = make('div', 'stu-search-row')
        const name = make('div')
        name.append(heading)
        const phrase = note(group.query)
        phrase.id = 'stu-search-query-label-' + index
        name.append(phrase)
        const navigation = make('span', 'stu-search-navigation')
        navigation.id = 'stu-search-nav-' + index
        const page = make('span')
        page.id = 'stu-search-page-' + index
        page.setAttribute('aria-live', 'polite')
        const change = delta => refreshImageRow(pending, index, refreshRow,
          delta === undefined ? {} : {page:pending.groups[index].page + delta})
        const prev = button('stu-search-prev-' + index, 'Назад', () => change(-1), 'stu-border stu-search-more')
        const next = button('stu-search-next-' + index, 'Вперёд', () => change(1), 'stu-border stu-search-more')
        const more = button('stu-search-more-' + index, 'Ещё 3 варианта', () => change(), 'stu-border stu-search-more')
        for (const control of [prev, next, more]) {
          control.setAttribute('aria-controls', 'stu-search-options-' + index)
          control.setAttribute('aria-label', control.textContent + '. ' + heading.textContent)
        }
        prev.title = 'Предыдущий набор без повторного поиска'
        next.title = 'Следующий сохранённый набор'
        more.disabled = !!targetMissing
        const { refine, editor, hide } = refinementControls(pending, index, refreshRow, more)
        const actions = make('span', 'stu-controls')
        actions.append(more, refine)
        function updateNavigation() {
          const current = pending.groups[index]
          navigation.hidden = !(current.pageCount > 1)
          page.textContent = `${current.page + 1} из ${current.pageCount}`
          prev.disabled = !!targetMissing || current.page === 0
          next.disabled = !!targetMissing || current.page === current.pageCount - 1
        }
        function refreshRow() {
          const current = pending.groups[index]
          phrase.textContent = current.query
          hide()
          renderTiles()
          updateNavigation()
          updateSelection()
        }
        navigation.append(prev, page, next)
        updateNavigation()
        row.append(name, navigation, actions, editor)
        ui.board.append(row)
        if (selectedPhoto) ui.board.append(selectedPhoto)
        const tiles = make('div', 'stu-search-options')
        tiles.id = 'stu-search-options-' + index
        tiles.setAttribute('role', 'group')
        tiles.setAttribute('aria-labelledby', heading.id)
        function renderTiles() {
          const { options } = pending.groups[index]
          tiles.replaceChildren()
          const buttons = []
          function choose(position) {
            pending.selected[index] = options[position].id
            buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(i === position)))
            updateSelection()
          }
          for (const [i, asset] of options.entries()) {
            const tile = button(`stu-choice-${index}-${i}`, '', () => choose(i), 'stu-search-option')
            buttons.push(tile)
            tile.setAttribute('aria-pressed', String(pending.selected[index] === asset.id))
            if (isImageData(asset.preview)) {
              const img = make('img')
              img.src = asset.preview
              img.alt = ''
              tile.append(img)
            }
            const title = asset.title || 'Изображение'
            tile.append(make('span', '', `${i + 1} · ${title}`))
            tile.title = title
            tile.setAttribute('aria-label', `${heading.textContent}. Вариант ${i + 1}. ${title}`)
            if (asset.credit || asset.source) {
              const credit = make('small', '', [asset.credit, asset.source].filter(Boolean).join(' · '))
              credit.title = credit.textContent
              tile.append(credit)
            }
            tiles.append(tile)
            if (deckChoices) {
              const zoom = button(`stu-choice-zoom-${index}-${i}`, '', () =>
                openChoicePreview(options, i, heading.textContent, choose, zoom), 'stu-choice-zoom')
              zoom.title = 'Увеличить изображение'
              zoom.setAttribute('aria-label', `Увеличить. ${heading.textContent}. Вариант ${i + 1}. ${title}`)
              zoom.setAttribute('aria-haspopup', 'dialog')
              // Overlay a separate action so zooming never toggles the selection.
              tile.style.gridArea = zoom.style.gridArea = '1 / ' + (i + 1)
              tiles.append(zoom)
            }
          }
        }
        renderTiles()
        ui.board.append(tiles)
      })
      const action = button('stu-search-apply', mode === 'deck' ? 'Вставить в презентацию' : 'Использовать изображение',
        () => continueSearch('apply'), 'stu-primary')
      updateSelection()
      block.append(controls(action, button('stu-search-decline', 'Отказаться', () => continueSearch('discard'), 'stu-border')))
    }
    return block
  }

  function validSearchQuery(query) {
    return query.length <= maxSearchQueryLength && /^[\p{L}\p{M}\p{N} ’'-]+$/u.test(query) && /[\p{L}\p{N}]/u.test(query)
  }

  function promptWithContext(prompt, context) {
    const start = 'Переписка:\n'
    const end = '\n\nНовое сообщение:\n'
    const budget = Math.min(6000, maxPromptLength - start.length - end.length - prompt.length)
    return context && budget > 0 ? start + context.slice(-budget) + end + prompt : prompt
  }

  async function compose(prompt, selection) {
    const chat = thread()
    const id = chat.id
    const images = mode === 'deck' ? [...chat.images].filter(id => items.get(id)?.kind === 'image') : []
    const context = chat.context.slice(-6).map(message =>
      `${message.role === 'user' ? 'Пользователь' : 'ИИ'}: ${message.text}`).join('\n')
    const request = { action: 'compose', mode, ...selection,
      prompt: selection.profile === 'dem-flux' ? prompt : promptWithContext(prompt, context),
      ...(id ? { id } : {}), ...(images.length ? { images } : {}),
    }
    chat.prompt = ''
    chat.messages.push({ role: 'user', text: prompt })
    renderEditor()
    const name = selection.profile === 'alice-free' ? 'Алиса AI' : 'Модель'
    const status = mode === 'deck' ? ' готовит слайды…' : ' работает над изображением…'
    const ok = await perform(selection.profile === 'dem-flux' ? localPhotoWaiting : name + status, () => dem.studio(request),
      response => receiveResponse(response, { action: 'compose', id, prompt, images }), true, true, selection.profile === 'dem-flux')
    if (!ok) {
      chat.prompt = prompt
      chat.messages.push({ role: 'notice', text: ui.status.textContent })
      renderEditor()
    }
  }

  async function refreshImageRow(pending, index, renderRow, {page, query}) {
    const chat = thread()
    if (activeJob || chat.pending !== pending || (pending.id && !items.has(pending.id))) return
    const previous = pending.groups[index]
    const navigating = page !== undefined
    // The first set may be partial. Later sets always contain three.
    const minOptions = mode === 'image' && page === 0 ? 1 : 3
    if (navigating && (!Number.isInteger(page) || page < 0 || page >= previous.pageCount || page === previous.page)) return
    const request = navigating ? {action:'choicePage', token:pending.token, index, page} :
      {action:'more', token:pending.token, index, ...(query === undefined ? {} : {query})}
    const ok = await perform(navigating ? 'Открываю варианты…' : 'Ищу ещё три варианта…', () => dem.studio(request), response => {
      const replacement = response?.replacement
      const group = replacement?.group
      if (!replacement?.token || replacement.index !== index || typeof group?.query !== 'string' || !validSearchQuery(group.query) ||
          (!navigating && group.query !== (query ?? previous.query)) ||
          !Number.isInteger(group.page) || !Number.isInteger(group.pageCount) || group.page < 0 || group.page >= group.pageCount ||
          (navigating ? group.page !== page || group.pageCount !== previous.pageCount :
            group.page !== previous.pageCount || group.pageCount !== previous.pageCount + 1) ||
          !Array.isArray(group.options) || group.options.length < minOptions || group.options.length > 3 ||
          new Set(group.options.map(option => option.id)).size !== group.options.length)
        throw Error('Не удалось открыть набор изображений. Выбор сохранён.')
      pending.token = replacement.token
      pending.groups[index] = group
      // A set's option IDs are stable. Keep only the selected ID for
      // previous sets, not their data URLs or a copy of the old row.
      const saved = pending.pageSelections[index]
      saved[previous.page] = pending.selected[index]
      pending.selected[index] = saved[group.page] ?? (mode === 'image' ? group.options[0].id : null)
      renderRow()
      return response.text
    }, !navigating, true)
    if (!ok && ui.status.textContent.includes('Предложение устарело')) {
      chat.pending = null
      chat.prompt ||= pending.prompt || ''
      chat.messages.push({role:'notice', text:ui.status.textContent})
      renderEditor()
    }
    return ok
  }

  async function continueSearch(action, queries) {
    const chat = thread(), pending = chat.pending
    if (activeJob || !pending) return
    if (action !== 'discard' && pending.id && !items.has(pending.id)) return
    const request = { action, token: pending.token }
    if (action === 'applyEditor') request.index = queries
    if (action === 'apply') {
      if (!pending.groups?.every((group, index) => group.options.some(asset => asset.id === pending.selected[index]))) return
      request.ids = pending.selected
    }
    if (action === 'search') {
      pending.queries = queries
      request.queries = queries
    }
    const localPhoto = action === 'applyEditor' && pending.editors?.[queries]?.local === true
    const status = { applyEditor: localPhoto ? localPhotoWaiting : 'Редактор обрабатывает фотографию… Это может занять несколько минут. Можно отменить.', search: mode === 'deck' ? 'Ищу и сравниваю изображения…' : 'Ищу изображения…', discard: 'Отмена поиска…', apply: 'Загружаю оригиналы с сайтов-источников…' }
    const credit = action === 'apply' && mode === 'image'
      ? pending.groups[0].options.find(asset => asset.id === pending.selected[0]) : null
    const ok = await perform(status[action], () => dem.studio(request),
      response => receiveResponse(response, { ...pending, action, credit }), action !== 'discard', true, localPhoto)
    if (!ok) {
      // Electron IPC preserves the message but drops custom error properties.
      if (action === 'discard' || ui.status.textContent.includes('Предложение устарело')) {
        chat.pending = null
        chat.prompt ||= pending.prompt || ''
      }
      chat.messages.push({ role: 'notice', text: ui.status.textContent })
      renderEditor()
    }
  }

  async function receiveResponse(response, { action, id, prompt, images = [], targetName = items.get(id)?.name, fromChat, credit }) {
    if (!response || typeof response !== 'object') throw Error('Студия не получила ответ')
    const chat = thread()
    if (response.recolor && mode === 'image' && id && action === 'compose') {
      const {token} = response.recolor
      let result
      const ok = await window.demPaintDialog(response.recolor, async ({color,tolerance,points}) => {
        result = await dem.studio({action:'applyRecolor',token,color,tolerance,points})
      })
      if (!ok) result = await dem.studio({action:'discard',token})
      return receiveResponse(result,{action:ok?'applyRecolor':'discard',id,prompt,fromChat})
    }
    const text = typeof response.text === 'string' ? response.text.trim() : ''
    const { offer, choices, item } = response
    if (item && (modes[mode].kind !== item.kind || !register(item, id))) throw Error('Студия не получила документ нужного типа')
    const shareable = !item && !offer && !choices && action === 'compose'
    if (text) {
      const [headline, ...sources] = item ? text.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [text]
      chat.messages.push({ role: 'assistant', text: headline, shareable, sources })
    }
    chat.pending = null
    const origin = { id, prompt, images, targetName }
    if (offer?.token && Array.isArray(offer.queries))
      chat.pending = { ...origin, token: offer.token, queries: offer.queries, editors:offer.editors, retry: action === 'search' }
    else if (choices?.token && Array.isArray(choices.groups) && choices.groups.length) {
      if (choices.groups.some(group => !group.options.length))
        chat.pending = { ...origin, token: choices.token, queries: choices.groups.map(group => group.query), retry: true }
      else chat.pending = { ...origin, token: choices.token, groups: choices.groups.map(group => ({ page:0, pageCount:1, ...group })),
        pageSelections: choices.groups.map(() => []),
        selected: choices.groups.map(group => mode === 'deck' ? null : group.options[0].id) }
    }
    if (shareable && text && prompt) chat.context = [...chat.context.slice(-4), { role: 'user', text: prompt }, { role: 'assistant', text }]
    else chat.context = []
    if (action === 'discard') chat.prompt ||= prompt || ''
    if (item) {
      if (credit?.source || credit?.credit)
        imageSources.set(item.id, [credit.credit, credit.source].filter(Boolean).join(' · '))
      await selectDocument(item.id, !!id && id === chat.id)
    }
    else if (fromChat) await showSelection()
    else renderEditor()
    return item ? 'Результат готов к просмотру и сохранению' : ''
  }

  window.demStudio = { init, open, importFiles, drawSlide: drawStudioSlide }
})()

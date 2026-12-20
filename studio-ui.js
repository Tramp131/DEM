'use strict'
;(() => {
  // The same schematic renderer is used by Studio and the offline PDF export.
  // It only consumes the inspected slide; loading arbitrary image URLs is forbidden.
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
        const font = Math.max(1, (Number(element.fontSize) || 20) * height / points)
        const lineHeight = font * 1.18
        const padding = Math.min(w * .04, font * .16)
        const maxWidth = w - padding * 2
        let top = y + padding
        const lastTop = y + h - font
        ctx.save()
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

  const items = new Map(), analysisResults = new Map()
  let ui, selectedId = '', compareId = '', slideIndex = 0, preview, mode = 'manual'
  let openSerial = 0, previewSerial = 0, previewInFlight = false, previewQueue = Promise.resolve(), activeJob = null
  let draft = [{}], draftIndex = 0, draftTheme = '#ff976e'
  let draftControls = null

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
  function input(id, value = '', type = 'text', placeholder = '') {
    const element = make('input')
    element.id = id
    element.type = type
    element.value = value
    element.placeholder = placeholder
    element.autocomplete = 'off'
    return element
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
  function section(title, ...children) {
    const block = make('section', 'stu-section')
    block.append(make('h4', '', title), ...children)
    return block
  }
  function expandable(title, ...children) {
    const block = make('details', 'stu-section')
    block.append(make('summary', '', title), ...children)
    return block
  }
  const current = () => items.get(selectedId)
  const imageChoices = () => [...items.values()].filter(item => item.kind === 'image')
    .map(item => [item.id, item.name])
  const availableProfiles = kind => (typeof profiles === 'undefined' ? [] : profiles).filter(p => !p.signedOut && !p.planDisabled &&
    (kind === 'generate' ? p.type === 'openai' : ['openai', 'ollama', 'anthropic', 'responses'].includes(p.type)))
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
  function defaultMode(item) { return item?.kind === 'image' ? 'image' : item ? 'slides' : 'manual' }

  function init() {
    if (ui) return
    const dialog = make('dialog')
    dialog.id = 'dem-studio-dialog'
    dialog.setAttribute('aria-labelledby', 'stu-title')
    const top = make('div', 'stu-top')
    const title = make('div', 'stu-title')
    const heading = make('h2', '', 'Студия')
    heading.id = 'stu-title'
    title.append(heading, make('small', '', 'Презентации и изображения'))
    const pick = button('stu-pick', 'Открыть файл', pickItems, 'stu-border')
    const newFile = button('stu-new', 'Новая презентация', newDocument, 'stu-border')
    const settings = button('stu-settings', 'Настройки', () => switchMode('settings'))
    const close = button('stu-close', 'Закрыть', closeDialog)
    top.append(title, controls(pick, newFile, settings, close))

    const workspace = make('div', 'stu-workspace')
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
    const next = button('stu-next', '›', () => navigate(1), 'stu-border')
    next.setAttribute('aria-label', 'Следующий слайд')
    const pageControls = controls(back, count, next)
    const compare = select('stu-compare', [['', 'Без сравнения']])
    compare.setAttribute('aria-label', 'Сравнить с версией')
    compare.onchange = () => { compareId = compare.value; return refreshPreview(true) }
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
    const tabs = make('div', 'stu-tabs')
    tabs.setAttribute('role', 'group')
    tabs.setAttribute('aria-label', 'Режим работы')
    const editorFields = fieldset()
    editorFields.className += ' stu-editor-fields'
    editor.append(tabs, editorFields)
    workspace.append(library, center, editor)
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
    ui = { dialog, pick, newFile, settings, close, libraryFields, documents, versions,
      file, gallery, previewFields, pageControls, back, count, next, compare, compareWrap, actions,
      save, pdf, attach, forget, editor, tabs, editorFields, status, cancel }
    updateBusy()
  }

  async function open(incoming = []) {
    init()
    if (!ui.dialog.open) ui.dialog.showModal()
    if (activeJob) return
    const serial = ++openSerial
    try {
      const list = await dem.studio({ action: 'list' })
      if (serial !== openSerial) return
      if (!Array.isArray(list)) throw Error('Не удалось получить список документов')
      // History contains descriptors, not live files. The registry is the only
      // authority for available versions, including when a chat still refers
      // to a version that the user has since removed.
      items.clear()
      for (const item of [...list].sort((a, b) => a.created - b.created)) register(item)
    } catch (error) {
      if (serial !== openSerial) return
      reportError(error)
      return showSelection()
    }
    if (activeJob) { renderLibrary(); return }
    const first = incoming.find(item => items.has(item.id))
    const unavailable = incoming.some(item => !items.has(item.id))
    if (first) {
      await selectDocument(first.id)
    } else if (unavailable) {
      selectedId = compareId = ''
      mode = 'manual'
      await showSelection()
    } else if (selectedId && items.has(selectedId)) {
      if (!items.has(compareId)) compareId = ''
      await showSelection()
    } else if (items.size && (mode !== 'manual' || !draft.some(slide => slide.title))) {
      await selectDocument([...items.keys()].at(-1))
    } else {
      selectedId = compareId = ''
      if (!['manual', 'settings', 'plan', 'generate'].includes(mode)) mode = 'manual'
      await showSelection()
    }
    if (unavailable && serial === openSerial) report('Выбранный документ удалён из студии или недоступен. Откройте исходный файл заново.', true)
  }
  function closeDialog() {
    if (activeJob) return
    ++openSerial
    ++previewSerial
    ui.dialog.close()
    if (previewInFlight) Promise.resolve(dem.studio({ action: 'cancel' })).catch(() => {})
  }
  function selectDocument(id, keepSlide = false) {
    if (!items.has(id)) return
    captureDraft()
    selectedId = id
    if (!keepSlide) slideIndex = 0
    slideIndex = Math.min(slideIndex, Math.max(0, (current().count || 1) - 1))
    compareId = ''
    mode = defaultMode(current())
    return showSelection()
  }
  function newDocument() {
    if (activeJob) return
    captureDraft()
    selectedId = ''
    compareId = ''
    mode = 'manual'
    return showSelection()
  }
  function switchMode(nextMode) {
    if (activeJob) return
    captureDraft()
    mode = nextMode
    renderEditor()
    if (!current()) renderDraftPreview()
  }
  function showSelection() {
    preview = null
    renderLibrary()
    renderFile()
    renderEditor()
    return refreshPreview()
  }
  function renderLibrary() {
    const groups = new Map()
    for (const item of items.values()) {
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
    if (!groups.size) ui.documents.append(note('Откройте PNG, JPEG, WebP или PPTX.'))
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
    ui.file.replaceChildren(make('h3', '', item ? item.name : 'Новая презентация'),
      make('small', '', item ? sizeLabel(item) : 'Ручное создание или составление по заданию'))
    ui.actions.hidden = !item
    ui.pdf.hidden = item?.kind !== 'pptx'
    ui.attach.hidden = !item || typeof window.demStudioAttach !== 'function'
    ui.compareWrap.hidden = !item || versionsFor(item).length < 2
    ui.compare.replaceChildren(option('', 'Без сравнения'))
    if (item) for (const [index, version] of versionsFor(item).entries()) {
      if (version.id !== item.id && version.kind === item.kind)
        ui.compare.append(option(version.id, (version.parentId ? `Версия ${index + 1}` : 'Исходная версия') + ` · ${version.name}`))
    }
    ui.compare.value = compareId
    ui.pageControls.hidden = item ? item.kind !== 'pptx' : mode !== 'manual'
    updatePageControls()
  }
  function updatePageControls() {
    const active = current()
    const index = active ? slideIndex : draftIndex
    const count = active ? preview?.count || active.count || 1 : draft.length
    ui.count.textContent = `Слайд ${index + 1} из ${count}`
    ui.back.disabled = index <= 0
    ui.next.disabled = index >= count - 1
    ui.pageControls.hidden = active ? active.kind !== 'pptx' : mode !== 'manual'
  }
  function navigate(delta) {
    if (activeJob) return
    if (!current()) {
      captureDraft()
      draftIndex = Math.min(draft.length - 1, Math.max(0, draftIndex + delta))
      renderEditor()
      renderDraftPreview()
      return
    }
    slideIndex = Math.max(0, Math.min((preview?.count || current().count || 1) - 1, slideIndex + delta))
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
      if (!/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(result?.dataUrl || '')) throw Error('Неверные данные предпросмотра изображения')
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
  function previewCard(title, child) {
    const card = make('figure', 'stu-preview-card')
    card.append(child, make('figcaption', '', title))
    return card
  }
  async function refreshPreview(keepEditor = false) {
    const serial = ++previewSerial
    keepEditor = keepEditor && !!preview
    if (!keepEditor) preview = null
    const item = current()
    if (!item) { renderDraftPreview(); return }
    updatePageControls()
    if (mode === 'slides' && !keepEditor) renderEditor()
    ui.gallery.replaceChildren(note('Загрузка предпросмотра…'))
    const compare = items.get(compareId)
    const index = slideIndex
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
        ui.gallery.replaceChildren(previewCard(compare ? 'Текущая версия' : item.name, currentView.content))
        if (mode === 'slides' && !keepEditor) renderEditor()
        if (compare) {
          try {
            const compareIndex = compare.kind === 'pptx' ? Math.min(index, Math.max(0, (compare.count || 1) - 1)) : 0
            const other = await imageOrSlide(compare, compareIndex)
            if (serial !== previewSerial) return
            ui.gallery.append(previewCard(compare.kind === 'pptx' ? `Для сравнения · слайд ${compareIndex + 1}` : 'Для сравнения', other.content))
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
    for (const el of [ui.pick, ui.newFile, ui.settings, ui.close, ui.libraryFields, ui.previewFields, ui.editorFields]) el.disabled = busy
    for (const el of ui.tabs.children) el.disabled = busy
    ui.cancel.hidden = !activeJob?.cancelable
    ui.cancel.disabled = !activeJob || activeJob.cancelRequested
  }
  async function perform(message, work, apply, cancelable = false) {
    if (activeJob) return
    const job = activeJob = { cancelable, cancelRequested: false, started: false }
    updateBusy()
    report(message)
    try {
      await previewQueue
      if (job.cancelRequested) { report('Остановлено'); return }
      job.started = true
      const result = await work()
      job.cancelable = false
      updateBusy()
      const completion = await apply(result)
      if (completion !== undefined) report(completion)
    } catch (error) {
      if (job.cancelRequested) report('Остановлено')
      else reportError(error)
    } finally {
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
    if (results?.length) await selectDocument(results[0].id)
    return results?.length ? 'Файлы открыты' : ''
  }
  function pickItems() {
    return perform('Выбор файла…', () => dem.studio({ action: 'pick' }), acceptImports)
  }
  function importFiles(files) {
    init()
    if (!ui.dialog.open) ui.dialog.showModal()
    if (activeJob) { report('Сначала завершите текущую операцию.', true); return }
    // Drop/paste uses the same queue and progress controls as native file pick.
    return perform('Импорт файлов…', () => dem.studio({ action: 'import', files }), acceptImports, true)
  }
  function mutate(request, message = 'Обработка…', cancelable = true) {
    const parent = request.id
    return perform(message, () => dem.studio(request), async result => {
      if (!register(result, parent)) throw Error('Студия не получила документ')
      if (request.illustrate) {
        const list = await dem.studio({ action: 'list' })
        items.clear()
        for (const item of [...list].sort((a, b) => a.created - b.created)) register(item)
      }
      const operation = request.action === 'edit' && request.operations[0]
      if (operation?.op === 'move') slideIndex = operation.to
      else if (operation?.op === 'duplicate') slideIndex = operation.to ?? operation.slide + 1
      else if (operation?.op === 'add') slideIndex = current()?.count || slideIndex
      await selectDocument(result.id, !!parent)
      if (request.action === 'create') { draft = [{}]; draftIndex = 0 }
      return 'Новая версия готова к просмотру и сохранению'
    }, cancelable)
  }
  function saveCurrent(format) {
    if (!current()) return
    const request = { action: 'save', id: selectedId, ...(format ? { format } : {}) }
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
    if (activeJob || !current()) return
    if (!confirm('Удалить выбранную версию из студии? Исходный файл на диске пользователя сохранится.')) return
    const id = selectedId, alternatives = versionsFor(current()).filter(item => item.id !== id)
    return perform('Удаление…', () => dem.studio({ action: 'forget', id }), async result => {
      if (!result) return 'Версия не удалена'
      items.delete(id)
      analysisResults.delete(id)
      const next = alternatives.at(-1) || [...items.values()].at(-1)
      if (next) await selectDocument(next.id)
      else await newSelectionAfterForget()
      return 'Версия удалена из студии'
    })
  }
  function newSelectionAfterForget() {
    selectedId = compareId = ''
    mode = 'manual'
    return showSelection()
  }

  function renderEditor() {
    const item = current()
    const choices = !item ? [['manual', 'Вручную'], ['plan', 'По заданию'], ['generate', 'Изображение ИИ']]
      : item.kind === 'image' ? [['image', 'Правка'], ['vision', 'Анализ'], ['generate', 'Редакт. ИИ'], ['plan', 'По заданию']]
        : [['slides', 'Слайды'], ['plan', 'По заданию']]
    ui.tabs.replaceChildren(...choices.map(([value, name]) => {
      const tab = button('stu-tab-' + value, name, () => switchMode(value))
      tab.setAttribute('aria-pressed', String(value === mode))
      return tab
    }))
    draftControls = null
    ui.editorFields.replaceChildren()
    if (mode === 'image') renderImageEditor(item)
    else if (mode === 'slides') renderSlidesEditor(item)
    else if (mode === 'manual') renderManualEditor()
    else if (mode === 'vision') renderVision(item)
    else if (mode === 'generate') renderGenerate(item)
    else if (mode === 'plan') renderPlan(item)
    else if (mode === 'settings') renderSettings()
    if (activeJob) updateBusy()
  }

  function numberValue(field, name, min, max, integer = true) {
    const text = field.value.trim()
    if (!text) return undefined
    const n = Number(text)
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) throw Error(`Недопустимое значение «${name}»`)
    return n
  }
  function runForm(fn) {
    return () => { if (activeJob) return; try { return fn() } catch (error) { reportError(error) } }
  }
  function renderImageEditor(item) {
    const width = input('stu-image-width', '', 'number', String(item.width))
    const height = input('stu-image-height', '', 'number', String(item.height))
    const rotate = select('stu-image-rotate', [['', 'Без поворота'], ['90', '90°'], ['180', '180°'], ['270', '270°']])
    const flip = select('stu-image-flip', [['', 'Без отражения'], ['horizontal', 'Горизонтально'], ['vertical', 'Вертикально']])
    const format = select('stu-image-format', [['', 'Как в оригинале'], ['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']])
    const quality = input('stu-image-quality', '', 'number', '0–100')
    const x = input('stu-crop-x', '', 'number', '0')
    const y = input('stu-crop-y', '', 'number', '0')
    const w = input('stu-crop-width', '', 'number', String(item.width))
    const h = input('stu-crop-height', '', 'number', String(item.height))
    const apply = button('stu-transform', 'Применить и создать версию', runForm(() => {
      const options = {}
      const newWidth = numberValue(width, 'Ширина', 1, 16384)
      const newHeight = numberValue(height, 'Высота', 1, 16384)
      const compression = numberValue(quality, 'Качество', 0, 100)
      if (newWidth !== undefined) options.width = newWidth
      if (newHeight !== undefined) options.height = newHeight
      if (rotate.value) options.rotate = Number(rotate.value)
      if (flip.value) options.flip = flip.value
      if (format.value) options.format = format.value
      if (compression !== undefined) options.quality = compression / 100
      if ([x, y, w, h].some(field => field.value.trim())) {
        const left = numberValue(x, 'X', 0, item.width - 1) ?? 0
        const top = numberValue(y, 'Y', 0, item.height - 1) ?? 0
        const cropWidth = numberValue(w, 'Ширина обрезки', 1, item.width - left) ?? item.width - left
        const cropHeight = numberValue(h, 'Высота обрезки', 1, item.height - top) ?? item.height - top
        options.crop = { x: left, y: top, width: cropWidth, height: cropHeight }
      }
      if (!Object.keys(options).length) throw Error('Выберите хотя бы одну правку')
      return mutate({ action: 'transform', id: item.id, options }, 'Обработка изображения…')
    }), 'stu-primary stu-full')
    ui.editorFields.append(note('Локальные правки выполняются без модели. При одном заданном размере пропорции сохраняются.'),
      section('Размер, px', controls(label('Ширина', width), label('Высота', height))),
      section('Ориентация', label('Поворот', rotate), label('Отражение', flip)),
      section('Формат', label('Файл', format), label('Качество, % (JPEG/WebP)', quality)),
      expandable('Обрезка, px', controls(label('X', x), label('Y', y)), controls(label('Ширина', w), label('Высота', h)),
        note('Координаты от левого верхнего угла. Обрезка применяется первой.')), apply)
  }

  function editSlide(operations) {
    return mutate({ action: 'edit', id: selectedId, operations }, 'Обновление презентации…')
  }
  function renderSlidesEditor(item) {
    const total = item.count || 1
    const texts = preview?.slide?.texts || []
    const textIndex = select('stu-pptx-index', texts.map((text, index) => [String(index), `${index + 1}. ${String(text).slice(0, 90)}`]), '0')
    const text = textarea('stu-pptx-text', texts[0] || '', '', 4)
    textIndex.onchange = () => { text.value = texts[Number(textIndex.value)] || '' }
    const replace = button('stu-pptx-replace', 'Заменить текст', runForm(() => editSlide([{ op: 'replace', slide: slideIndex, index: Number(textIndex.value), text: text.value }])), 'stu-primary stu-full')
    const color = input('stu-style-color', '', 'text', 'RRGGBB')
    const font = input('stu-style-font', '', 'number', 'pt')
    const weight = select('stu-style-bold', [['', 'Без изменения'], ['true', 'Полужирный'], ['false', 'Обычный']])
    const applyStyle = button('stu-pptx-style', 'Изменить оформление', runForm(() => {
      const op = { op: 'style', slide: slideIndex, index: Number(textIndex.value) }
      if (color.value.trim()) {
        const hex = color.value.trim().replace(/^#/, '')
        if (!/^[\da-f]{6}$/i.test(hex)) throw Error('Цвет должен содержать 6 шестнадцатеричных цифр')
        op.color = hex
      }
      const size = numberValue(font, 'Размер шрифта', 1, 400, false)
      if (size !== undefined) op.fontSize = size
      if (weight.value) op.bold = weight.value === 'true'
      if (Object.keys(op).length === 3) throw Error('Укажите параметры оформления')
      return editSlide([op])
    }), 'stu-border stu-full')
    const moveTo = input('stu-slide-to', String(slideIndex + 1), 'number')
    const move = button('stu-slide-move', 'Переместить', runForm(() => {
      const target = numberValue(moveTo, 'Номер слайда', 1, total)
      if (target === undefined || target === slideIndex + 1) throw Error('Укажите другой номер слайда')
      return editSlide([{ op: 'move', slide: slideIndex, to: target - 1 }])
    }), 'stu-border')
    const duplicate = button('stu-slide-duplicate', 'Дублировать', () => editSlide([{ op: 'duplicate', slide: slideIndex }]), 'stu-border')
    const remove = button('stu-slide-delete', 'Удалить', () => {
      if (activeJob || !confirm(`Удалить слайд ${slideIndex + 1} в новой версии?`)) return
      return editSlide([{ op: 'delete', slide: slideIndex }])
    }, 'stu-danger')
    remove.disabled = total <= 1
    ui.editorFields.append(note('Каждая правка создаёт отдельную версию PPTX. Предпросмотр передаёт структуру слайда схематически.'),
      section('Текст текущего слайда', ...(texts.length ? [label('Фрагмент', textIndex), label('Текст', text), replace,
        expandable('Оформление фрагмента', controls(label('Цвет HEX', color), label('Размер, pt', font)), label('Начертание', weight), applyStyle)] : [note('Доступные текстовые фрагменты отсутствуют.')])) ,
      section('Порядок слайдов', label('Переместить на позицию', moveTo), controls(move, duplicate, remove)),
      renderSlideImageTools(), renderAddSlideTools())
  }
  function renderSlideImageTools() {
    const image = select('stu-pptx-img', [['', 'Выберите изображение'], ...imageChoices()])
    const x = input('stu-pptx-img-x', '', 'number', '10')
    const y = input('stu-pptx-img-y', '', 'number', '25')
    const w = input('stu-pptx-img-w', '', 'number', '40')
    const h = input('stu-pptx-img-h', '', 'number', '50')
    const add = button('stu-pptx-add-image', 'Вставить изображение', runForm(() => {
      if (!image.value) throw Error('Выберите изображение из студии')
      const op = { op: 'image', slide: slideIndex, image: image.value }
      for (const [key, field] of [['x', x], ['y', y], ['w', w], ['h', h]]) {
        const value = numberValue(field, key, key === 'x' || key === 'y' ? 0 : 1, 100, false)
        if (value !== undefined) op[key] = value / 100
      }
      return editSlide([op])
    }), 'stu-border stu-full')
    const existing = (preview?.slide?.elements || []).filter(e => e.type === 'image' && Number.isInteger(e.imageIndex))
    const replaceIndex = select('stu-pptx-img-index', existing.map(e => [String(e.imageIndex), `Изображение ${e.imageIndex + 1}`]), String(existing[0]?.imageIndex ?? ''))
    const replace = button('stu-pptx-replace-image', 'Заменить изображение', runForm(() => {
      if (!image.value || !replaceIndex.value) throw Error('Выберите исходное и новое изображение')
      return editSlide([{ op: 'replaceImage', slide: slideIndex, index: Number(replaceIndex.value), image: image.value }])
    }), 'stu-border stu-full')
    return expandable('Изображения слайда', label('Изображение из студии', image),
      imageChoices().length ? note('Положение и размер в % от слайда. Пустые поля используют стандартное размещение.') : note('Откройте или сгенерируйте изображение, чтобы добавить его на слайд.'),
      controls(label('X, %', x), label('Y, %', y)), controls(label('Ширина, %', w), label('Высота, %', h)), add,
      ...(existing.length ? [label('Заменяемый объект', replaceIndex), replace] : []))
  }
  function renderAddSlideTools() {
    const form = slideForm({}, 'stu-add')
    return expandable('Добавить слайд в конец', form.element, button('stu-slide-add', 'Добавить слайд', runForm(() =>
      editSlide([{ op: 'add', slideData: readSlideForm(form, true) }])), 'stu-primary stu-full'))
  }

  function slideForm(value, prefix) {
    const title = input(prefix + '-title', value.title || '', 'text', 'Заголовок слайда')
    const body = textarea(prefix + '-body', value.body || '', 'Основной текст', 3)
    const bullets = textarea(prefix + '-bullets', value.bullets || '', 'По одному пункту на строку', 3)
    const image = select(prefix + '-image', [['', 'Без изображения'], ...imageChoices()], value.image || '')
    const table = textarea(prefix + '-table', value.table || '', 'Название | Значение\nКатегория | 42', 3)
    const chartType = select(prefix + '-chart-type', [['', 'Без диаграммы'], ['bar', 'Столбчатая'], ['line', 'Линейная'], ['pie', 'Круговая']], value.chartType || '')
    const chartTitle = input(prefix + '-chart-title', value.chartTitle || '', 'text', 'Название диаграммы')
    const chartLabels = textarea(prefix + '-chart-labels', value.chartLabels || '', 'Один показатель на строку', 2)
    const chartValues = textarea(prefix + '-chart-values', value.chartValues || '', 'Одно число на строку', 2)
    const notes = textarea(prefix + '-notes', value.notes || '', 'Заметки докладчика', 3)
    const form = make('div', 'stu-slide-form')
    const extras = expandable('Таблица, диаграмма и заметки', label('Таблица (столбцы разделять |)', table),
      label('Диаграмма', chartType), label('Название', chartTitle), label('Категории', chartLabels), label('Значения', chartValues), label('Заметки', notes))
    if (value.table || value.chartType || value.notes) extras.open = true
    form.append(label('Заголовок', title), label('Текст', body), label('Список', bullets), label('Изображение', image), extras)
    return { element: form, title, body, bullets, image, table, chartType, chartTitle, chartLabels, chartValues, notes }
  }
  function readFormFields(form) {
    const { element, ...fields } = form
    return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value]))
  }
  const splitLines = text => String(text || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  function normalizeSlide(value, validate = false) {
    const slide = { title: value.title?.trim() || '' }
    if (validate && !slide.title) throw Error('Введите заголовок слайда')
    if (value.body?.trim()) slide.body = value.body.trim()
    if (value.bullets?.trim()) slide.bullets = splitLines(value.bullets)
    if (value.image) slide.image = value.image
    if (value.table?.trim()) slide.table = splitLines(value.table).map(row => row.split(/[|\t]/).map(cell => cell.trim()))
    if (value.chartType) {
      const labels = splitLines(value.chartLabels)
      const values = splitLines(value.chartValues).map(n => Number(n.replace(',', '.')))
      if (validate && (!labels.length || values.length !== labels.length || !values.every(Number.isFinite)))
        throw Error('Для диаграммы нужны категории и соответствующие числовые значения')
      if (labels.length && labels.length === values.length && values.every(Number.isFinite)) {
        slide.chart = { type: value.chartType, labels, values }
        if (value.chartTitle?.trim()) slide.chart.title = value.chartTitle.trim()
      }
    }
    if (value.notes?.trim()) slide.notes = value.notes.trim()
    return slide
  }
  function readSlideForm(form, validate) { return normalizeSlide(readFormFields(form), validate) }
  function captureDraft() {
    if (draftControls) draft[draftIndex] = readFormFields(draftControls)
  }
  function renderManualEditor() {
    const form = draftControls = slideForm(draft[draftIndex], 'stu-draft')
    function updateDraft() { captureDraft(); renderDraftPreview() }
    for (const [key, element] of Object.entries(form)) if (key !== 'element') {
      element.oninput = updateDraft
      element.onchange = updateDraft
    }
    const theme = input('stu-draft-theme', draftTheme, 'color')
    theme.oninput = () => { draftTheme = theme.value }
    const add = button('stu-draft-add', 'Следующий слайд +', runForm(() => {
      captureDraft()
      normalizeSlide(draft[draftIndex], true)
      draft.push({})
      draftIndex = draft.length - 1
      renderEditor()
      renderDraftPreview()
    }), 'stu-border stu-full')
    const remove = button('stu-draft-remove', 'Удалить слайд', runForm(() => {
      captureDraft()
      if (draft.length <= 1) return
      draft.splice(draftIndex, 1)
      draftIndex = Math.min(draftIndex, draft.length - 1)
      renderEditor()
      renderDraftPreview()
    }), 'stu-danger')
    remove.disabled = draft.length <= 1
    const create = button('stu-create', 'Создать PPTX', runForm(() => {
      captureDraft()
      draftTheme = theme.value
      const slides = draft.map((value, index) => {
        try { return normalizeSlide(value, true) }
        catch (error) { throw Error(`Слайд ${index + 1}: ${error.message}`) }
      })
      return mutate({ action: 'create', slides, theme: draftTheme.replace(/^#/, '') }, 'Создание презентации…')
    }), 'stu-primary stu-full')
    ui.editorFields.append(note('Составьте один или несколько слайдов и создайте презентацию локально.'),
      form.element, add, remove, section('Оформление', label('Акцентный цвет', theme)), create)
  }
  function renderDraftPreview() {
    if (selectedId) return
    updatePageControls()
    if (mode !== 'manual') {
      ui.gallery.replaceChildren(make('div', 'stu-empty', mode === 'settings' ? 'Параметры студии' : 'Здесь появится результат'))
      return
    }
    const slide = normalizeSlide(draft[draftIndex])
    const stage = make('div', 'stu-draft-slide')
    stage.append(make('strong', '', slide.title || 'Заголовок слайда'), make('p', '', slide.body || ''))
    if (slide.bullets?.length) {
      const list = make('ul')
      list.append(...slide.bullets.map(text => make('li', '', text)))
      stage.append(list)
    }
    if (slide.image) stage.append(make('small', 'stu-draft-media', `Изображение: ${items.get(slide.image)?.name || 'Из студии'}`))
    if (slide.table?.length) stage.append(make('small', 'stu-draft-media', `Таблица · ${slide.table.length} строк`))
    if (slide.chart) stage.append(make('small', 'stu-draft-media', `Диаграмма · ${slide.chart.title || slide.chart.labels.join(', ')}`))
    const strip = make('div', 'stu-draft-strip')
    for (const [index, raw] of draft.entries()) {
      const b = button('stu-draft-page-' + index, `${index + 1}. ${raw.title || 'Новый слайд'}`, () => {
        if (activeJob) return
        captureDraft()
        draftIndex = index
        renderEditor()
        renderDraftPreview()
      }, 'stu-border')
      b.setAttribute('aria-pressed', String(index === draftIndex))
      strip.append(b)
    }
    ui.gallery.replaceChildren(stage, strip)
  }

  function remember(kind, profile, model, force = false) {
    if (typeof state === 'undefined') return Promise.resolve()
    const previous = state.studio?.[kind]
    if (!force && previous?.profile === profile && previous?.model === model) return Promise.resolve()
    state.studio = { ...state.studio, [kind]: { profile, model } }
    return typeof persist === 'function' ? Promise.resolve(persist()) : Promise.resolve()
  }
  function specialtyPicker(kind) {
    const available = availableProfiles(kind)
    const saved = state.studio?.[kind]
    const preferred = available.find(p => p.id === saved?.profile) || available.find(p => p.id === state.server) || available[0]
    const connection = select(`stu-${kind}-profile`, [['', 'Подключение не выбрано'], ...available.map(p => [p.id, p.name || p.id])], preferred?.id || '')
    const model = input(`stu-${kind}-model`, preferred ? saved?.profile === preferred.id ? saved.model || '' : preferred.id === state.server ? state.model || '' : preferred.model || preferred.models?.[0] || '' : '', 'text', 'Точный ID модели')
    const list = make('datalist')
    list.id = `stu-${kind}-catalog`
    model.setAttribute('list', list.id)
    const refreshModels = () => {
      const chosen = available.find(p => p.id === connection.value)
      list.replaceChildren(...(chosen?.models || []).map(name => option(name, name)))
    }
    refreshModels()
    connection.onchange = () => {
      const chosen = available.find(p => p.id === connection.value)
      model.value = chosen ? chosen.model || chosen.models?.[0] || '' : ''
      refreshModels()
      remember(kind, connection.value, model.value.trim()).catch(reportError)
    }
    model.onchange = () => remember(kind, connection.value, model.value.trim()).catch(reportError)
    function readSelection() {
      const profile = connection.value, name = model.value.trim()
      if (!profile || !name) throw Error('Выберите подключение и модель')
      return { profile, model: name }
    }
    const save = button(`stu-${kind}-save-settings`, 'Сохранить выбор', runForm(() => {
      const selection = readSelection()
      return remember(kind, selection.profile, selection.model, true).then(() => report('Выбор сохранён'), reportError)
    }), 'stu-border stu-full')
    const element = make('div')
    element.append(label('Подключение', connection), label('Модель (из списка или вручную)', model), list, save)
    if (!available.length) element.append(note('Добавьте и настройте подходящий API в разделе «Подключения» DEM.'))
    else if (kind === 'generate') element.append(note('Нужна модель с поддержкой OpenAI Images API. Можно ввести её ID вручную.'))
    else element.append(note('Выберите модель с поддержкой изображений.'))
    return { element, getSelection() {
      const selection = readSelection()
      remember(kind, selection.profile, selection.model).catch(reportError)
      return selection
    } }
  }
  function renderSettings() {
    ui.editorFields.append(section('Анализ и OCR', specialtyPicker('vision').element),
      section('Генерация изображений', specialtyPicker('generate').element),
      section('Создание и работа со слайдами по заданию', note('Используется текущая модель чата.')))
  }
  function renderVision(item) {
    const picker = specialtyPicker('vision')
    const prompt = textarea('stu-vision-prompt', '', 'Например, распознай текст или опиши изображение', 4)
    const output = textarea('stu-vision-result', analysisResults.get(item.id) || '', '', 7)
    output.readOnly = true
    const send = button('stu-send-analysis', 'Вставить результат в чат', () => {
      if (activeJob || !output.value) return
      const composer = document.getElementById('prompt')
      if (!composer) return
      composer.value += (composer.value ? '\n\n' : '') + output.value
      composer.dispatchEvent(new Event('input', { bubbles: true }))
      closeDialog()
      composer.focus()
    }, 'stu-border stu-full')
    send.disabled = !output.value
    const run = button('stu-vision-run', 'Анализировать', runForm(() => {
      if (!prompt.value.trim()) throw Error('Введите вопрос или команду для анализа')
      const request = { action: 'vision', id: item.id, ...picker.getSelection(), prompt: prompt.value.trim() }
      return perform('Анализ изображения…', () => dem.studio(request), result => {
        analysisResults.set(item.id, String(result || ''))
        output.value = analysisResults.get(item.id)
        send.disabled = !output.value
        return output.value ? 'Результат анализа готов' : 'Модель вернула пустой результат'
      }, true)
    }), 'stu-primary stu-full')
    ui.editorFields.append(picker.element, label('Задание', prompt), run, label('Результат (текст)', output), send,
      note('Передача изображения модели требует отдельного подтверждения в DEM. Вставленный результат останется в черновике чата.'))
  }
  function renderGenerate(item) {
    const picker = specialtyPicker('generate')
    const prompt = textarea('stu-generate-prompt', '', item ? 'Что изменить в текущем изображении?' : 'Опишите желаемое изображение', 6)
    const run = button('stu-generate-run', item ? 'Создать изменённую версию' : 'Сгенерировать изображение', runForm(() => {
      if (!prompt.value.trim()) throw Error('Введите описание изображения или правки')
      return mutate({ action: 'generate', ...(item ? { id: item.id } : {}), ...picker.getSelection(), prompt: prompt.value.trim() }, 'Генерация изображения…', true)
    }), 'stu-primary stu-full')
    ui.editorFields.append(picker.element, label('Задание', prompt), run,
      note('Модель получает задание и выбранное изображение при редактировании. Перед отправкой DEM запросит подтверждение.'))
  }
  function renderPlan(item) {
    const model = state.model, connection = (typeof profiles === 'undefined' ? [] : profiles).find(p => p.id === state.server && !p.signedOut && !p.planDisabled)
    const prompt = textarea('stu-plan-prompt', '', item?.kind === 'image' ? 'Например, уменьшить и повернуть' : item ? 'Опишите необходимые изменения слайдов' : 'Опишите тему, аудиторию и структуру презентации', 6)
    const images = select('stu-plan-images', imageChoices())
    images.multiple = true
    images.size = 4
    const generate = state.studio?.generate
    const illustrate = input('stu-plan-illustrate', '', 'checkbox')
    illustrate.checked = false
    const illustrationChoice = make('label', 'stu-checkbox')
    illustrationChoice.append(illustrate, make('span', '', 'Сгенерировать иллюстрации'))
    const run = button('stu-plan-run', item ? 'Выполнить задание' : 'Создать презентацию', runForm(() => {
      if (!connection || !model) throw Error('Выберите основное подключение и модель в чате DEM')
      if (!prompt.value.trim()) throw Error('Введите задание')
      const imageIds = item?.kind === 'image' ? [] : [...images.selectedOptions].map(x => x.value)
      return mutate({ action: 'plan', ...(item ? { id: item.id } : {}), profile: state.server, model: state.model,
        prompt: prompt.value.trim(), ...(imageIds.length ? { images: imageIds } : {}),
        ...(item?.kind !== 'image' && generate?.profile && illustrate.checked ? { generate, illustrate: true } : {}) }, 'Выполнение задания…', true)
    }), 'stu-primary stu-full')
    run.disabled = !connection || !model
    ui.editorFields.append(section('Основная модель чата', note(connection && model ? `${connection.name || connection.id} · ${model}` : 'Выберите модель в главном окне DEM.')),
      label('Задание', prompt))
    if (item?.kind !== 'image') {
      if (imageChoices().length) ui.editorFields.append(label('Иллюстрации из студии (необязательно)', images), note('Для нескольких изображений удерживайте Ctrl или ⌘.'))
      if (generate?.profile) ui.editorFields.append(illustrationChoice, note('До 4 новых изображений. Каждый запрос к модели генерации потребует отдельного подтверждения.'))
      else ui.editorFields.append(note('Для автоматической генерации до 4 иллюстраций сохраните профиль и модель генерации в настройках студии.'))
    }
    ui.editorFields.append(run, note('Модель предлагает структуру или типизированные правки. DEM запросит отдельное подтверждение передачи данных.'))
  }

  window.demStudio = { init, open, importFiles, drawSlide: drawStudioSlide }
})()

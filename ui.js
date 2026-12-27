'use strict'
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)]
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (x) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        x
      ],
  )
const icon = (k) => icons[k] || ''
const uid = () => crypto.randomUUID()
const dialog = $('#dialog'),
  modal = $('#modal'),
  input = $('#prompt')
let state = {
    chats: [],
    customRoles: [],
    memory: '',
    draftRoleId: demRoles.defaultId,
  },
  profiles = [],
  pending = [],
  importing = false,
  busy = false,
  project = '',
  folder = '',
  enabled = false,
  stream,
  activeSend,
  verified = '',
  toastTimer
const server = () => profiles.find((x) => x.id === state.server)
const current = () => state.chats.find((x) => x.id === state.current)
const activeRole = () =>
  demRoles.resolve(state, current()?.roleId ?? state.draftRoleId)
// Send message bodies only for changed chats. Keep failed writes dirty for retry.
const dirtyMessages = new Map()
function storedMessage(message) {
  if (!message.webTransient) return message
  return {
    role: message.role,
    localOnly: true,
    text: message.role === 'user' ? 'Запрос в браузере' : 'Содержимое вкладки не сохранено.',
  }
}
async function persist(changed = []) {
  for (const chat of changed) dirtyMessages.set(chat.id, Symbol())
  const sent = new Map(dirtyMessages)
  const chats = state.chats.map(({ messages, ...meta }) =>
    sent.has(meta.id) ? { ...meta, messages: messages.map(storedMessage) } : meta,
  )
  await dem.persist({ ...state, chats })
  for (const [id, revision] of sent)
    if (dirtyMessages.get(id) === revision) dirtyMessages.delete(id)
}
const route = (p) =>
  [
    p.type,
    p.url,
    p.id,
    ...(p.auth === 'router' ? [state.model.split('/')[0]] : []),
  ].join('|')
function notify(msg) {
  if (dialog.open) {
    feedback(msg, true)
    return
  }
  clearTimeout(toastTimer)
  $('#toast').textContent = msg
  $('#toast').hidden = false
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 3600)
}
window.onunhandledrejection = (e) =>
  notify(e.reason?.message || String(e.reason))
function feedback(msg, error = false) {
  if (!$('#feedback')) return
  $('#feedback').textContent = msg
  $('#feedback').classList.toggle('error', error)
}
function click(id, fn) {
  $(id).onclick = fn
}
function popup(title, body, wide = false) {
  closeRolePicker()
  dialog.classList.toggle('wide', wide)
  modal.innerHTML =
    '<div class="row"><h2 class="grow">' +
    esc(title) +
    '</h2><button id="close">' +
    icon('x') +
    '</button></div>' +
    body +
    '<div id="feedback"></div>'
  click('#close', () => dialog.close())
  if (!dialog.open) dialog.showModal()
}
function entry(symbol, title, detail = '', active = false) {
  return (
    '<button class="entry ' +
    (active ? 'selected' : '') +
    '">' +
    icon(symbol) +
    '<span class="grow">' +
    esc(title) +
    '<small>' +
    esc(detail) +
    '</small></span>' +
    icon(active ? 'check' : 'chevron-right') +
    '</button>'
  )
}
function end(label, extra = '') {
  return (
    '<div class="row end">' +
    extra +
    '<button class="primary" id="ok">' +
    label +
    '</button></div>'
  )
}
function field(id, label, value = '', placeholder = '', type = 'text') {
  return (
    '<label for="' +
    id +
    '">' +
    label +
    '</label><input id="' +
    id +
    '" type="' +
    type +
    '" value="' +
    esc(value) +
    '" placeholder="' +
    esc(placeholder) +
    '" autocomplete="off">'
  )
}
function locked() {
  if (aliceSaving) {
    notify('Дождитесь сохранения настройки Алисы')
    return true
  }
  if (importing) {
    notify('Дождитесь загрузки вложения')
    return true
  }
  if (busy || running || submitting)
    notify('Сначала остановите текущую операцию')
  return busy || running || submitting
}
const rolePopover = $('#role-popover'),
  roleOptions = $('#role-options'),
  roleTriggers = [$('#agents'), $('#agent')]
let roleTrigger = null

function selectRole(id) {
  if (locked()) return false
  const c = current()
  if (c) c.roleId = id
  else state.draftRoleId = id
  update()
  persist()
  return true
}
function closeRolePicker(restoreFocus = false) {
  if (!roleTrigger) return false
  const trigger = roleTrigger
  roleTrigger = null
  rolePopover.hidePopover()
  trigger.setAttribute('aria-expanded', 'false')
  if (restoreFocus) trigger.focus()
  return true
}
function placeRolePicker() {
  if (!roleTrigger) return
  const margin = 12,
    gap = 6,
    rect = roleTrigger.getBoundingClientRect(),
    above = rect.top - margin - gap,
    below = window.innerHeight - rect.bottom - margin - gap,
    placeAbove = roleTrigger.id === 'agent' ? above >= below : below < above,
    space = Math.max(0, placeAbove ? above : below)
  rolePopover.style.setProperty('--role-popover-space', space + 'px')
  const width = rolePopover.offsetWidth
  rolePopover.style.left =
    Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin)) +
    'px'
  rolePopover.style.top =
    (placeAbove
      ? rect.top - gap - rolePopover.offsetHeight
      : rect.bottom + gap) + 'px'
}
function openRolePicker(trigger, edge) {
  if (locked()) return
  closeRolePicker()
  const active = activeRole().id
  const options = demRoles.all(state).map((role) => {
    const option = document.createElement('button')
    option.type = 'button'
    option.className = 'role-option'
    option.dataset.roleId = role.id
    option.tabIndex = -1
    option.setAttribute('role', 'option')
    option.setAttribute('aria-selected', String(role.id === active))
    option.innerHTML =
      '<span><strong>' +
      esc(role.name) +
      '</strong><small>' +
      esc(role.description) +
      '</small></span>' +
      (role.id === active ? icon('check') : '')
    option.onclick = () => {
      selectRole(role.id)
      closeRolePicker(true)
    }
    return option
  })
  roleOptions.replaceChildren(...options)
  roleTrigger = trigger
  rolePopover.showPopover({ source: trigger })
  trigger.setAttribute('aria-expanded', 'true')
  placeRolePicker()
  const selected = options.find((option) => option.dataset.roleId === active)
  const focus =
    edge === 'first' ? options[0] : edge === 'last' ? options.at(-1) : selected
  focus.focus()
}
function setupRolePicker() {
  for (const trigger of roleTriggers) {
    trigger.onclick = () => {
      if (roleTrigger === trigger) closeRolePicker(true)
      else openRolePicker(trigger)
    }
    trigger.onkeydown = (e) => {
      if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return
      e.preventDefault()
      openRolePicker(trigger, e.key === 'ArrowDown' ? 'first' : 'last')
    }
  }
  roleOptions.onkeydown = (e) => {
    const options = [...roleOptions.children]
    let target = options.indexOf(document.activeElement)
    if (e.key === 'ArrowDown') target = Math.min(target + 1, options.length - 1)
    else if (e.key === 'ArrowUp') target = Math.max(target - 1, 0)
    else if (e.key === 'Home') target = 0
    else if (e.key === 'End') target = options.length - 1
    else return
    e.preventDefault()
    options[target].focus()
  }
  const dismissOutside = (e) => {
    if (
      roleTrigger &&
      !rolePopover.contains(e.target) &&
      !roleTriggers.some((trigger) => trigger.contains(e.target))
    )
      closeRolePicker()
  }
  document.addEventListener('pointerdown', dismissOutside)
  document.addEventListener('focusin', dismissOutside)
  window.addEventListener('resize', placeRolePicker)
}
function memory() {
  if (locked()) return
  popup(
    'Память',
    '<div class="note">Здесь можно сохранить предпочтения и факты о себе. Этот текст получит каждая выбранная модель, включая внешние. Не добавляйте пароли и ключи.</div><textarea class="field" id="notes" placeholder="Например, отвечай мне на русском…">' +
      esc(state.memory) +
      '</textarea>' +
      end('Сохранить'),
  )
  click('#ok', () => {
    state.memory = $('#notes').value
    dialog.close()
    persist()
  })
}
function update() {
  const p = effectiveServer(),
    prefs = alicePrefs(),
    empty = !current(),
    roleLabel = 'DEM · ' + activeRole().name
  syncAliceQuick(prefs)
  document.body.classList.toggle('connected', !!p && verified === p.id)
  $('#model span').textContent = p
    ? modelName(p, effectiveModel(p))
    : aliceWindowLabel
  $('#model').title = p ? p.name + ' · ' + p.url
    : aliceWindowLabel + ' · ' + aliceWindowUrl
  $('#host').innerHTML = p
    ? esc(p.name) + '<small>' + esc(new URL(p.url).host) + '</small>'
    : esc(aliceWindowLabel) + '<small>' + esc(aliceWindowUrl) + '</small>'
  $('#sidebar-role').textContent = roleLabel
  $('#composer-role').textContent = roleLabel
  $('#agent').title = roleLabel + ' · Выбрать роль'
  $('#mode').classList.toggle('active', enabled)
  $('#welcome').hidden = !empty
  $('#export').disabled = empty
  $('#hint').textContent = enabled
    ? 'Модель видит файлы проекта · Запись и команды по подтверждению'
    : p
      ? 'Отправка в ' +
        new URL(p.url).host +
        ' · Запуск и отправка вывода по подтверждению'
      : 'Отправка в alice.yandex.ru · История хранится на этом компьютере'
  if (p?.auth === 'chatgpt') {
    const hint = $('#hint')
    if (!enabled)
      hint.textContent =
        'Используется план ChatGPT · Запуск и отправка вывода по подтверждению'
    else hint.append(' · План ChatGPT')
    hint.insertAdjacentHTML(
      'beforeend',
      '<button id="planUsage">Управление лимитами ↗</button>',
    )
    click('#planUsage', () => dem.browser('usage'))
  }
  $('#runCommand').disabled = busy || running || submitting
  searchNotice()
  $('#send').innerHTML = icon(busy ? 'square' : 'arrow-up')
  $('#runAndAnalyze').disabled = busy || running || submitting
  $('#send').title = busy ? 'Остановить' : 'Отправить'
  historyList()
}
function historyList() {
  const q = $('#query').value.toLowerCase(),
    list = state.chats.filter(
      (c) =>
        !q ||
        c.title.toLowerCase().includes(q) ||
        c.messages.some((m) => m.text.toLowerCase().includes(q)),
    )
  $('#history').innerHTML =
    list
      .map(
        (c) =>
          '<div class="item ' +
          (c.id === state.current ? 'on' : '') +
          '"><button>' +
          esc(c.title) +
          '</button><button title="Действия">' +
          icon('ellipsis') +
          '</button></div>',
      )
      .join('') ||
    '<div class="note">' +
      (q ? 'Ничего не найдено' : 'Здесь появятся ваши чаты') +
      '</div>'
  $$('.item').forEach((el, i) => {
    const chat = list[i]
    el.firstChild.onclick = () => switchChat(chat)
    el.lastChild.onclick = () => {
      if (locked()) return
      popup(
        'Чат',
        field('title', 'Название', chat.title) +
          end(
            'Сохранить',
            '<button class="danger" id="delete">Удалить чат</button>',
          ),
      )
      click('#ok', () => {
        chat.title = $('#title').value.trim() || chat.title
        dialog.close()
        historyList()
        persist()
      })
      click('#delete', () => {
        if (!confirm('Удалить этот чат и вложения из истории DEM?')) return
        const selected = state.current === chat.id
        if (selected && !canSwitchChat()) return
        state.chats = state.chats.filter((x) => x !== chat)
        dirtyMessages.delete(chat.id)
        dialog.close()
        if (selected) activateChat()
        else {
          historyList()
          persist()
        }
      })
    }
  })
}
function canSwitchChat() {
  return !locked() && (!(input.value.trim() || pending.length) || confirm('Очистить черновик?'))
}
function switchChat(chat) {
  if (canSwitchChat()) activateChat(chat)
}
function activateChat(chat) {
  closeRolePicker()
  state.current = chat?.id
  if (!chat) state.draftRoleId = demRoles.defaultId
  enabled = false
  pending = []
  prefill('')
  attachments()
  render()
  persist()
}
function prefill(s) {
  input.value = s
  input.focus()
  resize()
}
function resize() {
  input.style.height = 'auto'
  input.style.height = Math.min(185, input.scrollHeight) + 'px'
  searchNotice()
}
function searchNotice() {
  const notice = $('#searchNotice')
  let web
  const text = input.value.trim()
  try { web = webIntent(text) } catch { /* Invalid drafts are checked on send. */ }
  const p = effectiveServer()
  coachNotice(p, text, web)
  notice.hidden = !web?.autoSearch
  if (notice.hidden) return
  const recipient = p
    ? [p.name, effectiveModel(p), new URL(p.url).host].filter(Boolean).join(' · ')
    : 'бесплатный чат Алисы на ' + aliceWindowUrl
  notice.textContent = pending.length
    ? 'Уберите вложения перед поиском в Яндексе. Файлы не отправлены.'
    : 'Яндекс получит запрос, а ' + recipient + ' — запрос и выдачу. Без подтверждения.'
}
function studioButton(item, host) {
  const button = document.createElement('button')
  button.className = 'media-link'
  button.textContent = item.name
  button.title = 'Открыть в студии'
  button.onclick = () => { if (!locked()) return window.demStudio.open([item]) }
  host.append(button)
}
function attachments() {
  const host = $('#files')
  host.replaceChildren()
  pending.forEach((f, i) => {
    const row = document.createElement('span')
    if (f.kind) studioButton(f, row)
    const remove = document.createElement('button')
    remove.innerHTML = (f.kind ? '' : icon('file-text') + esc(f.name)) + icon('x')
    remove.title = 'Убрать вложение ' + f.name
    remove.onclick = () => {
      pending.splice(i, 1)
      attachments()
    }
    row.append(remove)
    host.append(row)
  })
  searchNotice()
}
function add(files) {
  if (
    files.concat(pending).length > 8 ||
    files.concat(pending).reduce((s, f) => s + (f.text?.length || 0), 0) > 250000
  ) throw Error('До 8 файлов и 250 000 символов за сообщение')
  pending.push(...files)
  attachments()
  input.focus()
}
window.demStudioAttach = item => {
  if (locked()) return false
  if (!pending.some(x => x.id === item.id)) add([item])
  return true
}
async function attachFiles(read) {
  if (locked()) return
  const draft = pending
  importing = true
  syncAliceQuickLock()
  $('#send').disabled = true
  $('#attach').disabled = true
  try {
    const files = await read()
    if (pending === draft) add(files)
  } finally {
    importing = false
    syncAliceQuickLock()
    $('#send').disabled = false
    $('#attach').disabled = false
  }
}
function importMedia(event) {
  const transfer = event.dataTransfer || event.clipboardData
  if (!transfer?.files?.length) return
  const files = Array.from(transfer.files)
  if (event.type === 'paste' && !files.some(f => /^image\//.test(f.type) || /\.pptx$/i.test(f.name))) return
  event.preventDefault()
  if (dialog.open || locked()) return
  const inStudio = $('#dem-studio-dialog')?.open
  if (files.length + (inStudio ? 0 : pending.length) > 8) return notify('Выберите до 8 файлов')
  let total = 0
  for (const f of files) {
    if (!/\.(?:png|jpe?g|webp|pptx)$/i.test(f.name || 'image.png'))
      return notify('Поддерживаются PNG, JPEG, WebP и PPTX')
    total += f.size
    if (f.size > (/\.pptx$/i.test(f.name) ? 32 : 16) * 1024 * 1024 || total > 64 * 1024 * 1024)
      return notify('Лимит на изображение 16 МБ, на PPTX 32 МБ, на все вложения 64 МБ')
  }
  const read = () => Promise.all(files.map(async f => ({
    name: f.name || 'image.png', data: new Uint8Array(await f.arrayBuffer()),
  })))
  if (inStudio) return read().then(bytes => window.demStudio.importFiles(bytes)).catch(e => notify(e.message))
  return attachFiles(async () => dem.studio({ action: 'import', files: await read() }))
    .catch(e => notify(e.message))
}
async function chooseFolder() {
  if (locked()) return
  const r = await dem.folder()
  if (!r) return
  terminalPath(r.root)
  project = r.root
  enabled = false
  $('#project').hidden = false
  await tree('', 0, r)
  update()
}
let treeRequest = 0, folderOffset = 0
async function tree(rel, offset = 0, page) {
  if (!project) return
  const request = ++treeRequest
  const result = page || (await dem.list({ rel, offset }))
  if (request !== treeRequest) return
  if (offset && !result.items.length) return tree(rel)
  folder = rel
  folderOffset = offset
  const items = [...result.items]
  if (offset)
    items.unshift({ name: 'Предыдущая страница', offset: Math.max(0, offset - 400) })
  if (result.nextOffset != null)
    items.push({ name: 'Следующая страница', offset: result.nextOffset })
  $('#crumb').textContent = rel || project
  $('#crumb').title = project
  if (rel)
    items.unshift({
      name: '..',
      dir: true,
      path: rel.split('/').slice(0, -1).join('/'),
    })
  $('#tree').innerHTML =
    items
      .map(
        (x) =>
          '<button>' +
          icon(x.offset != null ? 'chevron-right' : x.dir ? 'folder' : 'file-text') +
          '<span>' +
          esc(x.name) +
          '</span></button>',
      )
      .join('') || '<div class="note">Папка пуста</div>'
  $$('#tree button').forEach(
    (b, i) =>
      (b.onclick = async () => {
        const x = items[i]
        if (x.offset != null) return tree(rel, x.offset)
        if (x.dir) return tree(x.path)
        const text = await dem.view(x.path)
        if (text?.kind) return window.demStudio.open([text])
        popup(
          x.path,
          '<pre>' + esc(text) + '</pre>' + end('Прикрепить к сообщению'),
          true,
        )
        click('#ok', () => {
          add([{ name: x.path, text }])
          dialog.close()
        })
      }),
  )
}
async function toggleMode() {
  if (locked()) return
  if (!effectiveServer()) return settings()
  if (enabled) {
    enabled = false
    update()
    return
  }
  if (!project) await chooseFolder()
  if (
    project &&
    confirm(
      'Разрешить модели на ' +
        effectiveServer().url +
        ' запрашивать список и содержимое файлов в ' +
        project +
        '?\n\nНе выбирайте папки с секретами. Запись и запуск команд в терминале требуют отдельных подтверждений. Для обычного чата с вложениями нажмите «Отмена».',
    )
  ) {
    enabled = true
    update()
  }
}
function markdown(node, s) {
  node.innerHTML = DOMPurify.sanitize(marked.parse(s, { breaks: true }), {
    ALLOWED_TAGS: [
      'p',
      'ul',
      'ol',
      'li',
      'pre',
      'code',
      'strong',
      'em',
      'del',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'hr',
      'br',
      'blockquote',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
    ],
    ALLOWED_ATTR: [],
  })
  for (const block of node.querySelectorAll('pre')) {
    const code = block.textContent,
      b = document.createElement('button')
    b.innerHTML = icon('copy')
    b.title = 'Копировать код'
    b.onclick = () => copy(code)
    block.prepend(b)
  }
}
async function copy(s) {
  await dem.copy(s)
  notify('Скопировано')
}
const messageRole = (m) =>
  m.roleName || demRoles.resolve(state, demRoles.defaultId).name
function renderAlicePrompt(el, m) {
  if (typeof m.alicePrompt !== 'string' || !m.alicePrompt) return
  const slot = el.querySelector('.alice-prompt-slot')
  if (slot.children.length) return // Keep the user's open state during streaming.
  const details = document.createElement('details'),
    summary = document.createElement('summary'),
    content = document.createElement('div')
  details.className = 'alice-prompt'
  summary.textContent = 'Промпт Алисы'
  content.className = 'alice-prompt-text'
  content.textContent = m.alicePrompt
  details.append(summary, content)
  slot.append(details)
}
function message(m) {
  const el = document.createElement('article')
  el.className = 'msg ' + m.role
  if (m.role === 'user') {
    if (m.files?.length)
      el.innerHTML =
        '<div class="tags">' +
        m.files.filter(f => !f.kind).map((f) => '<span>' + esc(f.name) + '</span>').join('') +
        '</div>'
    for (const f of m.files || []) if (f.kind) studioButton(f, el)
    el.append(document.createTextNode(m.text))
  } else {
    el.innerHTML =
      '<div class="who"><img src="mark.svg" alt=""><span>DEM</span>' +
      '<span class="message-role">' +
      esc(messageRole(m)) +
      '</span><small>' +
      esc(m.model) +
      '</small></div><div class="steps"></div><div class="alice-prompt-slot"></div><div class="markdown"></div><div class="status"></div><div class="error"></div><div class="actions"><button>' +
      icon('copy') +
      'Копировать</button><button>' +
      icon('download') +
      'Сохранить</button></div>'
    el.querySelector('.steps').textContent = m.steps?.join('\n') || ''
    el.querySelector('.error').textContent = m.error || ''
    renderAlicePrompt(el, m)
    markdown(el.querySelector('.markdown'), m.text)
    el.querySelector('.actions').hidden = !m.text
    el.querySelector('.actions button').onclick = () => copy(m.text)
    el.querySelector('.actions button:last-child').onclick = () =>
      dem.export({ name: 'DEM.md', text: m.text })
  }
  if (m.artifact) studioButton(m.artifact, el)
  $('#messages').append(el)
  return el
}
function bottom() {
  const s = $('#scroll')
  s.scrollTop = s.scrollHeight
}
function render() {
  update()
  $('#messages').replaceChildren()
  current()?.messages.forEach(message)
  bottom()
}
function repaint(final = false) {
  if (!stream) return
  const { m, el, status } = stream,
    s = $('#scroll'),
    follow = s.scrollHeight - s.scrollTop - s.clientHeight < 110
  el.querySelector('.steps').textContent = m.steps.join('\n')
  el.querySelector('.status').textContent = status
  renderAlicePrompt(el, m)
  const body = el.querySelector('.markdown')
  body.classList.toggle('streaming', !final)
  if (final) markdown(body, m.text)
  else if (m.text.length > stream.rendered) {
    // Append text nodes only. Parse and sanitize the full Markdown once at the end.
    body.append(document.createTextNode(m.text.slice(stream.rendered)))
    stream.rendered = m.text.length
  }
  if (follow) bottom()
}
function review(data) {
  if (dialog.open) dialog.close()
  popup(
    'Разрешить запись?',
    '<div class="note">' +
      esc(data.file) +
      '</div><div id="review">' +
      (data.before === null
        ? ''
        : '<div>Сейчас<pre>' + esc(data.before) + '</pre></div>') +
      '<div>Предложение<pre>' +
      esc(data.content) +
      '</pre></div></div>' +
      end(
        data.before === null ? 'Создать файл' : 'Заменить с копией',
        '<button id="no">Отклонить</button>',
      ),
    true,
  )
  dialog.oncancel = (e) => {
    e.preventDefault()
    answer(false)
  }
  function answer(ok) {
    dialog.oncancel = null
    dialog.close()
    dem.approve(ok)
  }
  click('#no', () => answer(false))
  click('#close', () => answer(false))
  click('#ok', () => answer(true))
  $('#no').focus()
}
async function prepareClose(id) {
  // Main has already stopped any active job. Wait for its IPC result so that
  // the last visible text is saved before the history checkpoint is written.
  if (stream) stream.cancelled = true
  try {
    await activeSend?.catch(() => {}) // A failed write is retried below.
    await persist()
  } catch (error) {
    return dem.closeReady({ id, error: error.message })
  }
  return dem.closeReady({ id })
}
dem.onUpdate((d) => {
  if (d.prepareClose) return prepareClose(d.prepareClose)
  if (d.terminal) return terminalEvent(d.terminal)
  if (!stream) return
  if (d.review) return review(d.review)
  if (d.alicePrompt) stream.m.alicePrompt = d.alicePrompt
  if (d.text) {
    stream.m.text += d.text
    stream.status = ''
  }
  if (d.action) stream.m.steps.push(d.action + ' ' + d.path)
  if (d.status) stream.status = d.status
  if (d.separator && stream.m.text) stream.m.text += '\n\n'
  if (!stream.timer)
    stream.timer = setTimeout(() => {
      if (stream) {
        stream.timer = null
        repaint()
      }
    }, 65)
})
function serialize(m) {
  const extra = (m.files || [])
    .map((f) => '\n\nФайл ' + f.name + (f.kind ? '' : ':\n' + f.text))
    .join('')
  return { role: m.role, content: m.text + extra, ...(m.trace?.length ? { trace: m.trace } : {}) }
}
function studioIntent(text, files) {
  const deck = files.some(f => f.kind === 'pptx')
  const photo = files.some(f => f.kind === 'image')
  const command = /^\/(pptx|image|vision|edit)(?:\s+|$)/i.exec(text)
  const task = command ? text.slice(command[0].length).trim() : text
  let mode = { pptx: 'deck', image: 'image', vision: 'vision', edit: deck ? 'deck' : 'transform' }[command?.[1].toLowerCase()]
  if (!mode) {
    if (deck || /^(?:(?:пожалуйста|можешь)[, ]+)?(?:созда[йт]|сдела[йт]|подготов|собер|сгенерир|состав|напиши|create|make|build).{0,80}(?:презентаци|слайд|pptx|presentation|slides?\b)/iu.test(text))
      mode = 'deck'
    else if (/^(?:нарисуй|draw\b|(?:сделай|создай|сгенерируй|generate|create).{0,40}(?:картинк|иллюстраци|изображени|фотографи|image\b|picture\b))/iu.test(text))
      mode = 'image'
    else if (photo) {
      if (/обреж|обрез|поверн|переверн|отрази|уменьш|увелич|масштаб|размер|конвертир|преобразуй в|сохрани в|crop|resize|rotate|convert|flip/iu.test(text))
        mode = 'transform'
      else if (/замен|измени|перерису|убери|удали|дорису|добавь|разукрась|(?:пере|по|рас)крас|поменяй цвет|смени цвет|сделай|recolou?r|paint\b|change the colou?r|replace|remove|redraw|add\b|edit\b/iu.test(text))
        mode = 'image'
      else mode = 'vision'
    }
  }
  if (!mode) return null
  const attachments = files.filter(f => !f.kind)
  if (attachments.length && mode !== 'deck') throw Error('Для этой операции уберите текстовые файлы')
  const prompt = (task || (command ? '' : 'Опиши содержимое')) +
    attachments.map(f => '\n\nМатериал для слайдов\n' + f.text).join('')
  if (!prompt.trim()) throw Error('После команды добавьте задание')
  return { mode, prompt, ids: files.filter(f => f.kind).map(f => f.id) }
}
function stopMessage() {
  if (stream) stream.cancelled = true
  return dem.stop()
}
function send(fromTerminal = false) {
  if (importing) return
  if (fromTerminal && locked()) return
  if (busy) return stopMessage()
  activeSend = submitMessage(fromTerminal)
  return activeSend
}
async function submitMessage(fromTerminal) {
  if (aliceSaving) return notify('Дождитесь сохранения настройки Алисы')
  if (running || submitting) return notify('Дождитесь завершения команды')
  const p = effectiveServer()
  const model = effectiveModel(p)
  const terminalCommand = fromTerminal ? line.value : undefined
  if (fromTerminal && !terminalCommand.trim()) {
    line.focus()
    return notify('Введите команду')
  }
  const text = fromTerminal
    ? 'Проанализируй результат команды из терминала и объясни возможные ошибки.'
    : input.value.trim()
  if (!text && !pending.length) return
  let intent, web
  try {
    if (!fromTerminal) {
      const browserIntent = webIntent(text)
      if (browserIntent?.autoSearch && pending.length) throw Error('Уберите вложения перед поиском в Яндексе')
      if (!pending.length || /^\/web(?:\s|$)/i.test(text)) web = browserIntent
      if (web && pending.length) throw Error('Уберите вложения перед работой с браузером')
      if (!web) intent = studioIntent(text, pending)
    }
  } catch (e) { return notify(e.message) }
  const coach = !fromTerminal && !intent && !enabled && !pending.length &&
    !web && coachRoute(p, alicePrefs())
  const directAlice = !!coach?.direct
  if (!p && !directAlice && !intent && !web) return settings()
  let c = current()
  if (
    !directAlice && !intent && !web && c && c.messages.some(m => !m.localOnly) &&
    c.route !== route(p) &&
    !confirm(
      'Сменилось подключение. Отправить историю, вывод команд и вложения этого чата в «' +
        p.name +
        '» (' +
        p.url +
        ', ' +
        model +
        ')' +
        '? Для отдельного диалога нажмите «Отмена» и создайте новый чат.',
    )
  )
    return
  const u = {
    role: 'user',
    text: text || 'Изучи вложения',
    files: fromTerminal ? [] : pending,
    ...(fromTerminal || intent || web || coach ? { localOnly: true } : {}),
    ...(web ? { webTransient: true } : {}),
    ...(directAlice ? { aliceWindow:true } : {}),
  }
  closeRolePicker()
  const role = activeRole()
  if (!c)
    c = {
      id: uid(),
      title: web ? 'Браузер' : (text || pending[0].name).slice(0, 65),
      roleId: role.id,
      messages: [],
    }
  state.chats = [c, ...state.chats.filter((x) => x !== c)]
  state.current = c.id
  if (p && ((!web && !intent) || !c.route)) c.route = route(p)
  c.messages.push(u)
  const history = c.messages
    // Keep unsent messages and attachments from previous versions private.
    .filter((x) => (x === u || !x.localOnly) && (x.role === 'user' || x.text || x.trace?.length))
    .map(serialize)
  const m = {
    role: 'assistant',
    name: 'DEM',
    roleName: role.name,
    model: directAlice || (intent && !p) ? aliceWindowLabel : web && !web.analyze ? 'Браузер' : modelName(p, model),
    text: '',
    steps: [],
  }
  if (coach) m.localOnly = true
  if (directAlice) m.aliceWindow = true
  if (web) m.webTransient = m.localOnly = true
  if (intent) m.localOnly = true
  let proposal
  c.messages.push(m)
  if (!fromTerminal) {
    pending = []
    attachments()
    prefill('')
  }
  busy = true
  update()
  message(u)
  const el = message(m)
  stream = { m, el, rendered: 0, status: 'Ожидание ответа…' }
  repaint()
  bottom()
  try {
    await persist([c])
    if (stream.cancelled) throw Error('Остановлено')
    if (intent) {
      const selection = p ? { profile:p.id, model } : { profile:'alice-free', model:'alice-free' }
      const media = u.files.filter(f => f.kind)
      const mode = intent.mode === 'transform' ? 'image' : intent.mode
      const source = media.find(f => f.kind === (mode === 'deck' ? 'pptx' : 'image'))
      if (media.filter(f => f.kind === 'pptx').length > 1 ||
          (mode !== 'deck' && (media.length > 1 || media.some(f => f.kind !== 'image'))))
        throw Error('Выберите один исходный файл. К презентации можно приложить несколько иллюстраций.')
      if (intent.mode === 'transform' && !source) throw Error('Прикрепите изображение для правки.')
      if (!p && mode === 'vision') throw Error('Для распознавания выберите подключённую модель, которая видит изображения.')
      const request = mode === 'vision'
        ? { action:'chat', ...intent, ...selection }
        : { action:'compose', mode, prompt:intent.prompt, ...selection, id:source?.id,
            images:mode === 'deck' ? media.filter(f => f.kind === 'image').map(f => f.id) : [] }
      const result = await dem.studio(request)
      m.text = result.text
      // Browser tokens and previews are transient. Never persist them in chat history.
      if ((result.offer || result.recolor) && !stream.cancelled) {
        proposal = { media, step:{ ...selection, mode, prompt:intent.prompt, response:result } }
        m.text += ' Продолжите в Студии.'
      }
      if (result.item) {
        m.artifact = result.item
        studioButton(m.artifact, el)
      }
      return
    }
    if (web) {
      const result = await dem.chat({
        id: p?.id || 'alice-free', model: p ? model : 'alice-free', webRequest: true,
        history: [{ role: 'user', content: text }],
      })
      if (result.profiles) await syncProfiles(result.profiles)
      m.text = result.text
      if (!result.done) throw Error(result.error)
      return
    }
    let advice
    if (coach) {
      stream.status = directAlice ? 'Жду ответ Алисы…' : 'Готовлю подсказку…'
      repaint()
      let prepared
      try {
        prepared = await prepareTurn(coach, text)
      } catch (err) {
        u.localOnly = m.localOnly = true
        if (!input.value) prefill(text)
        if (!stream.cancelled) throw err
        prepared = { cancelled:true }
      }
      if (stream.cancelled || prepared.cancelled) {
        u.localOnly = m.localOnly = true
        m.error = 'Остановлено'
        if (!input.value) prefill(text)
        return
      }
      if (directAlice) {
        m.text = prepared.reply
        return
      }
      delete u.localOnly
      delete m.localOnly
      advice = prepared.advice
      stream.status = 'Ожидание ответа…'
      repaint()
    }
    const result = await dem.chat({
      id: p.id, model,
      ...(advice ? { advice } : {}),
      history,
      system:
        demRoles.system(role) +
        (state.memory ? '\nПамять пользователя:\n' + state.memory : ''),
      folder: enabled ? project : '',
      terminalCommand,
    })
    if (result.profiles) await syncProfiles(result.profiles)
    m.text = result.text
    m.steps = result.steps
    if (result.trace) m.trace = result.trace
    if (advice && result.alicePrompt) m.alicePrompt = result.alicePrompt
    if (result.done) {
      if (fromTerminal) u.localOnly = false
      verified = p.id
    } else if (result.error === 'Остановлено') m.error = result.error
    else throw Error(result.error)
  } catch (err) {
    m.error = err.message
    verified = ''
    if (!web && enabled && /tools|function calling|инструмент/i.test(m.error))
      m.error += ' Если модель не поддерживает инструменты, отключите «Проект».'
  } finally {
    clearTimeout(stream.timer)
    stream.status = ''
    repaint(true)
    stream = null
    el.querySelector('.error').textContent = m.error || ''
    el.querySelector('.actions').hidden = !m.text
    busy = false
    update()
    if (enabled && !web) tree(folder, folderOffset)
    await persist([c])
    if (proposal) await window.demStudio.open(proposal.media, proposal.step)
  }
}
const panel = $('#terminal'),
  line = $('#commandLine'),
  log = $('#termLog')
let recent = [],
  cursor = 0,
  running = false,
  submitting = false
function terminalOpen(open, focus = false) {
  panel.hidden = !open
  $('#terminalToggle').classList.toggle('active', open)
  $('main').classList.toggle('withTerm', open)
  if (open) {
    log.scrollTop = log.scrollHeight
    if (focus) line.focus()
  }
}
function terminalPath(cwd) {
  $('#termDir').textContent = cwd
  $('#termDir').title = cwd + ' · Выбрать папку проекта'
}
function logLine(text, cls) {
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 50
  if (cls === 'chunk' && log.lastElementChild?.className === 'chunk') {
    log.lastElementChild.firstChild.appendData(text)
  } else {
    const part = document.createElement('div')
    part.className = cls
    part.textContent = text
    log.append(part)
  }
  while (log.childElementCount > 120) log.firstElementChild.remove()
  if (follow) log.scrollTop = log.scrollHeight
}
function terminalEvent(d) {
  if (d.kind === 'text') return logLine(d.text, 'chunk')
  if (d.kind === 'start' || d.kind === 'denied') {
    terminalOpen(true)
    if (d.kind === 'denied') {
      logLine('Запуск отклонён. Команда не выполнялась.', 'result')
      return
    }
    running = true
    if (d.server && stream) {
      stream.status = 'Выполняю скрипт…'
      repaint()
    }
    logLine(
      (d.server ? d.source + ' · ' : '') + d.cwd + ' > ' + d.command,
      'submitted',
    )
    if (!d.server || d.source === 'Терминал') {
      if (recent.at(-1) !== d.command) recent.push(d.command)
      recent = recent.slice(-50)
      cursor = recent.length
      if (line.value === d.command) line.value = ''
      sizeLine()
    }
  }
  if (d.kind === 'end') {
    running = false
    logLine(d.summary, d.code === 0 && !d.stopped ? 'result' : 'result error')
  }
  syncAliceQuickLock()
  $('#termStop').disabled = !running
  $('#runAndAnalyze').disabled = busy || running || submitting
  $('#runCommand').disabled = busy || running || submitting
  $('#terminalToggle').classList.toggle('working', running)
}
function sizeLine() {
  line.style.height = 'auto'
  line.style.height = Math.min(line.scrollHeight, 92) + 'px'
}
async function submitCommand() {
  if (running || submitting || locked() || !line.value.trim()) return
  submitting = true
  syncAliceQuickLock()
  $('#runAndAnalyze').disabled = true
  $('#runCommand').disabled = true
  try {
    terminalPath(await dem.command(line.value))
    if (project) tree(folder, folderOffset)
  } finally {
    submitting = false
    syncAliceQuickLock()
    $('#runAndAnalyze').disabled = running
    $('#runCommand').disabled = running
    line.focus()
  }
}
function setupTerminal() {
  click('#terminalToggle', () => terminalOpen(panel.hidden, true))
  click('#termClose', () => terminalOpen(false))
  click('#termMax', () => panel.classList.toggle('large'))
  click('#termStop', () => dem.interrupt())
  click('#termDir', chooseFolder)
  click('#termCopy', () => copy(log.innerText))
  click('#termClear', () => {
    log.replaceChildren()
    recent = []
    cursor = 0
  })
  click('#runCommand', submitCommand)
  click('#runAndAnalyze', () => send(true))
  line.oninput = sizeLine
  line.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      submitCommand()
    }
    if (
      e.ctrlKey &&
      e.code === 'KeyC' &&
      running &&
      line.selectionStart === line.selectionEnd
    ) {
      e.preventDefault()
      dem.interrupt()
    }
    if (
      !line.value.includes('\n') &&
      ['ArrowUp', 'ArrowDown'].includes(e.key)
    ) {
      e.preventDefault()
      cursor = Math.max(
        0,
        Math.min(recent.length, cursor + (e.key === 'ArrowUp' ? -1 : 1)),
      )
      line.value = recent[cursor] || ''
      sizeLine()
    }
  }
}

function setupWelcome() {
  for (const mode of ['deck', 'image']) {
    click('#welcome-' + mode, () => {
      if (!locked()) return window.demStudio.open([], { mode })
    })
  }
  click('#welcome-files', () => attachFiles(() => dem.pick()))
  click('#welcome-project', () => { if (!locked()) $('#project').hidden = false })
  click('#welcome-terminal', () => { if (!locked()) terminalOpen(true, true) })
  function prepare(role, prefix) {
    if (!selectRole(role)) return
    prefill(input.value.startsWith(prefix) ? input.value : prefix + input.value)
  }
  click('#welcome-code', () => prepare('code', 'Помоги реализовать '))
  click('#welcome-text', () => prepare('editor', 'Отредактируй текст:\n'))
}

async function boot() {
  setupTerminal()
  terminalPath(await dem.terminalInfo())
  $$('[data-icon]').forEach((x) =>
    x.insertAdjacentHTML('afterbegin', icon(x.dataset.icon)),
  )
  const data = await dem.load()
  vendors = data.presets
  if (data.state) {
    state = structuredClone(data.state)
    if (demRoles.migrate(state)) await persist(state.chats)
  }
  await syncProfiles(data.profiles)
  click('#new', () => switchChat())
  click('#find', () => {
    $('#query').hidden = !$('#query').hidden
    $('#query').value = ''
    historyList()
    $('#query').focus()
  })
  let searchTimer
  $('#query').oninput = () => {
    clearTimeout(searchTimer)
    searchTimer = setTimeout(historyList, 200)
  }
  click('#collapse', () => {
    $('#side').hidden = true
    $('#expand').hidden = false
  })
  click('#expand', () => {
    $('#side').hidden = false
    $('#expand').hidden = true
  })
  click('#bottom', settings)
  click('#connections', settings)
  $('#aliceQuick').onchange = toggleAliceQuick
  click('#model', chooseModel)
  click('#memory', memory)
  setupRolePicker()
  click('#workspace', () => ($('#project').hidden = !$('#project').hidden))
  click('#closePanel', () => ($('#project').hidden = true))
  click('#refresh', () => tree(folder, folderOffset))
  click('#choose', chooseFolder)
  click('#mode', toggleMode)
  click('#attach', () => attachFiles(() => dem.pick()))
  if (typeof dem.studio === 'function') window.demStudio.init()
  click('#welcome-search', () => {
    if (locked()) return
    const draft = input.value
    prefill(/^\/search(?:\s|$)/i.test(draft) ? draft : '/search ' + draft)
  })
  setupWelcome()
  click('#studio', () => {
    if (!locked()) return window.demStudio.open()
  })
  document.addEventListener('dragover', e => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
  })
  document.addEventListener('drop', importMedia)
  document.addEventListener('paste', importMedia)
  click('#send', () => send())
  click('#export', () => {
    const c = current()
    dem.export({
      name: 'DEM-chat.md',
      text:
        '# ' +
        c.title +
        '\n\n' +
        c.messages
          .map(
            (m) =>
              '## ' +
              (m.role === 'user'
                ? 'Вы'
                : ['DEM', messageRole(m), m.model]
                    .filter(Boolean)
                    .join(' · ')) +
              '\n\n' +
              serialize(m).content,
          )
          .join('\n\n'),
    })
  })
  input.oninput = resize
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      if (!busy) send()
    }
  }
  document.addEventListener('keydown', (e) => {
    if (dialog.open || $('#dem-studio-dialog')?.open) return
    if (e.key === 'Escape' && closeRolePicker(true)) {
      e.preventDefault()
      return
    }
    if (e.ctrlKey && e.code === 'Backquote') {
      e.preventDefault()
      terminalOpen(panel.hidden, true)
      return
    }
    if (e.key === 'Escape' && busy) stopMessage()
    if (e.ctrlKey && e.code === 'KeyN') {
      e.preventDefault()
      switchChat()
    }
    if (e.ctrlKey && e.code === 'KeyK') {
      e.preventDefault()
      chooseModel()
    }
  })
  render()
  input.focus()
  if (data.warning) notify(data.warning)
}
boot()

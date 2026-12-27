'use strict'
const {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  safeStorage,
  shell,
  Menu,
  clipboard,
  session,
} = require('electron')
const fs = require('node:fs'),
  path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createHistory } = require('./history')
const { webIntent } = require('./web-intent')
const { adviceText, browserPrompt } = require('./alice-prompts')
const { askInBackground } = require('./alice-window')
const { searchYandex } = require('./search-window')
const { createWebSession } = require('./web-session')
const { createStudio, supportsMedia } = require('./studio')
const { createImageSearch } = require('./studio-search')
const { createRenderer } = require('./studio-render')
const { createLocalEditor, assetsFor } = require('./studio-flux')
const ws = require('./workspace'),
  { runTurn } = require('./agent-loop')
app.setName('DEM')
app.setAppUserModelId('personal.dem.desktop')
const page = pathToFileURL(path.join(__dirname, 'index.html')).href
let win,
  root = '',
  job,
  approval,
  profileFile,
  historyStore,
  studio,
  web,
  rendererLoaded = false,
  closing = false,
  pendingClose,
  restartOnClose = false,
  profiles = []
const store = require('./store')
const storeWarnings = []
const load = (file, fallback) => store.load(file, fallback, (text) => storeWarnings.push(text))
const save = store.save
function handle(name, fn) {
  ipcMain.handle(name, async (e, arg) => {
    if (!win || e.sender !== win.webContents || e.senderFrame?.url !== page)
      throw Error('Нет доступа')
    try {
      return { value: await fn(arg) }
    } catch (err) {
      return { error: err.message }
    }
  })
}
function emit(msg) {
  if (win && !win.isDestroyed()) win.webContents.send('update', msg)
}
const { createAccounts, presets } = require('./accounts')
const accounts = createAccounts({
  safeStorage,
  open: async (url) => {
    try {
      await shell.openExternal(url)
    } catch {
      throw Error('Не удалось открыть системный браузер')
    }
  },
  read: () => profiles,
  write: (next) => {
    save(profileFile, next)
    profiles = next
  },
  getHost: () => {
    const file = path.join(app.getPath('userData'), 'host.json')
    const host = load(file, null)
    if (host?.id) return host.id
    const id = 'urn:uuid:' + crypto.randomUUID()
    save(file, { id })
    return id
  },
})
handle('load', async () => {
  const state = await historyStore.load()
  rendererLoaded = true
  const warning = [...storeWarnings.splice(0), historyStore.takeWarning()].filter(Boolean).join(' ')
  return { state, profiles: accounts.visible(), presets, ...(warning ? { warning } : {}) }
})
handle('closeReady', ({ id, error }) => {
  if (pendingClose && pendingClose.id === id) pendingClose.finish(error)
})
function finishRendererSave() {
  if (!rendererLoaded) return
  const id = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish('Окно не подтвердило сохранение истории'), 15000)
    function finish(error) {
      clearTimeout(timer)
      pendingClose = null
      if (error) reject(Error(error))
      else resolve()
    }
    pendingClose = { id, finish }
    try { emit({ prepareClose: id }) } catch (e) { finish(e.message) }
  })
}
handle('persist', (data) => historyStore.save(data))

// Автообновление из ветки publish. Токен чтения хранится в safeStorage.
const { createUpdater } = require('./updater')
let updater,
  updateState = { state: 'none' },
  updateTimer
function updateTokenFile() {
  return path.join(app.getPath('userData'), 'update.json')
}
function readUpdateToken() {
  if (process.env.DEM_UPDATE_TOKEN) return process.env.DEM_UPDATE_TOKEN
  try {
    const { cipher } = load(updateTokenFile(), {})
    return cipher && safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(cipher, 'base64'))
      : ''
  } catch {
    return ''
  }
}
async function checkUpdates() {
  if (!updater) return updateState
  const r = await updater.check()
  if (r.state !== 'busy') updateState = r
  if (win && !win.isDestroyed()) win.webContents.send('updater', updateState)
  return updateState
}
handle('updateState', () => updateState)
handle('updateCheck', checkUpdates)
handle('updateToken', async (token) => {
  if (typeof token !== 'string' || token.length > 500)
    throw Error('Некорректный токен')
  if (!safeStorage.isEncryptionAvailable())
    throw Error('Безопасное хранилище недоступно. Задайте DEM_UPDATE_TOKEN')
  save(updateTokenFile(), {
    cipher: safeStorage.encryptString(token.trim()).toString('base64'),
  })
  return checkUpdates()
})
handle('updateRestart', () => {
  if (job || consoleSession.busy || studio?.busy)
    throw Error('Дождитесь окончания текущей операции')
  restartOnClose = true
  win.close()
})
handle('probe', accounts.probe)
handle('store', accounts.store)
handle('remove', accounts.remove)
handle('login', accounts.login)
handle('cancelLogin', accounts.cancel)
handle('catalog', accounts.reload)
handle('browser', accounts.browser)
handle('copy', (s) => clipboard.writeText(s))
const mediaFilter = { name: 'Изображения и презентации', extensions: ['png', 'jpg', 'jpeg', 'webp', 'pptx'] }
function startStudio(dir) {
  const renderer = createRenderer(BrowserWindow)
  const localEditor = createLocalEditor({
    dir: path.join(dir,'models','flux2-klein-4b'), render: renderer.render,
    progress: text => {
      if (win && !win.isDestroyed()) win.webContents.send('local-photo-progress', text)
    },
    confirm: async bytes => (await dialog.showMessageBox(win, {
      type: 'question', message: 'Установить локальный редактор FLUX.2 klein 4B?',
      detail: [
        'DEM скачает недостающие файлы модели с Hugging Face и движок stable-diffusion.cpp с GitHub (до ' +
          Math.ceil(bytes / 1000000).toLocaleString('ru-RU') + ' МБ). Для полной установки нужно около 6 ГБ свободного места.',
        'DEM проверит контрольные суммы и запустит движок на этом устройстве. Фото и задание останутся на компьютере.',
        'Модель бесплатна. После установки подключение к интернету для правок не требуется.',
      ].join('\n\n'),
      buttons: ['Отмена', 'Скачать и запустить'], defaultId: 0, cancelId: 0, noLink: true,
    })).response === 1,
  })
  return createStudio({
    dir, accounts, ...renderer, localEditor,
    askAlice: (text, signal) => askInBackground({ WebContentsView, session }, text, signal),
    searchImages: createImageSearch({ WebContentsView, session }),
    pick: async () => (await dialog.showOpenDialog(win, {
      title: 'Открыть локальную копию в студии',
      properties: ['openFile', 'multiSelections'], filters: [mediaFilter],
    })).filePaths,
    selectSave: async ({ name, ext }) => (await dialog.showSaveDialog(win, {
      title: 'Сохранить копию', defaultPath: path.basename(name),
      filters: [{ name: ext.toUpperCase(), extensions: ext === 'jpeg' ? ['jpeg','jpg'] : [ext] }],
    })).filePath,
    confirmReplace: async file => (await dialog.showMessageBox(win, {
      type: 'warning', message: 'Заменить существующий файл?',
      detail: file + '\nСтарая версия сохранится рядом с расширением .bak.',
      buttons: ['Отмена', 'Заменить с копией'], defaultId: 0, cancelId: 0,
    })).response === 1,
    consent: async ({ recipient, model, purpose, data, prompt, free }) => (await dialog.showMessageBox(win, {
      type: 'question', message: 'Передать данные модели?',
      detail: [purpose, 'Получатель — ' + recipient, 'Модель — ' + model, 'Данные — ' + data,
        free ? 'Бесплатный веб-чат Алисы в фоновом режиме.' : 'Сервис может списать плату за запрос.', '', prompt.slice(0, 1000) +
        (prompt.length > 1000 ? '…' : '')].join('\n'),
      buttons: ['Отмена', 'Передать один раз'], defaultId: 0, cancelId: 0, noLink: true,
    })).response === 1,
  })
}
handle('studio', args => {
  if (args?.action !== 'cancel' && (closing || job || consoleSession.busy))
    throw Error('Дождитесь окончания текущей операции')
  return studio.request(args)
})
handle('pick', async () => {
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    title: 'Прикрепить текст UTF-8, изображение или презентацию PPTX',
  })
  if (filePaths.length > 8) throw Error('За раз можно выбрать до 8 файлов')
  const files = []
  for (const f of filePaths)
    files.push(supportsMedia(f) ? await studio.importFile(f) : { name: path.basename(f), text: ws.read(f) })
  return files
})
handle('export', async ({ name, text }) => {
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.basename(name),
  })
  if (filePath) fs.writeFileSync(filePath, text)
  return !!filePath
})
// Approvals live in a separate, sandboxed window. The chat has no IPC
// method for accepting a command, even when a file review is also pending.
function ask(details, signal) {
  if (signal.aborted || !win || win.isDestroyed()) return Promise.resolve(false)
  return new Promise((resolve) => {
    const modal = new BrowserWindow({
      parent: win,
      modal: true,
      show: false,
      width: 740,
      height: 550,
      minWidth: 500,
      minHeight: 460,
      backgroundColor: '#191a1e',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'confirm-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    let done = false
    const wc = modal.webContents
    const cancel = () => finish(false)
    function finish(ok) {
      if (done) return
      done = true
      ipcMain.removeListener('decision', decide)
      signal.removeEventListener('abort', cancel)
      if (!modal.isDestroyed()) modal.destroy()
      resolve(ok === true && !signal.aborted)
    }
    function decide(e, ok) {
      if (e.sender === wc && e.senderFrame === wc.mainFrame) finish(ok)
    }
    ipcMain.on('decision', decide)
    signal.addEventListener('abort', cancel, { once: true })
    modal.once('closed', cancel)
    wc.once('render-process-gone', cancel)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (e) => e.preventDefault())
    modal
      .loadFile(path.join(__dirname, 'confirm.html'))
      .then(() => {
        if (done) return
        wc.send('details', details)
        modal.show()
      })
      .catch(cancel)
  })
}
const { terminal } = require('./terminal')
const computer = require('./computer')
const consoleSession = terminal({ ask, emit: (terminal) => emit({ terminal }) })
let terminalDir
handle('terminalInfo', () => terminalDir || root || app.getPath('home'))
handle('command', async (command) => {
  if (job || studio?.busy) throw Error('Дождитесь ответа модели или остановите генерацию')
  const result = await consoleSession.request({
    command,
    cwd: terminalDir || root || app.getPath('home'),
  })
  if (result.directory) terminalDir = result.directory
  return terminalDir || root || app.getPath('home')
})
handle('interrupt', () => consoleSession.stop())

handle('folder', async () => {
  if (job || consoleSession.busy || studio?.busy)
    throw Error('Дождитесь окончания текущей операции')
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Выберите отдельную папку проекта',
  })
  if (!filePaths.length) return
  const f = fs.realpathSync(filePaths[0])
  if (path.parse(f).root === f || f === app.getPath('home'))
    throw Error('Выберите папку отдельного проекта')
  const page = await ws.listPage(f, '')
  terminalDir = f
  root = f
  return { root, ...page }
})
handle('list', ({ rel, offset }) => ws.listPage(root, rel, offset))
handle('view', (rel) => {
  const file = ws.resolve(root, rel)
  return supportsMedia(file) ? studio.importFile(file) : ws.read(file)
})
handle('approve', (ok) => approval?.(ok === true))
function stop() {
  studio?.stop()
  accounts.cancel()
  job?.abort()
  consoleSession.stop()
  approval?.(false)
}
handle('stop', stop)
// Separate IPC keeps the helper away from the primary model's system text,
// project, serialized attachments, tool loop and conversation history.
handle('coach', async ({ mode, text, direct }) => {
  if (closing || job || consoleSession.busy || studio?.busy) throw Error('DEM занят')
  if (mode !== 'window') return { skip:true }
  const webAction = typeof text === 'string' && webIntent(text)
  if (typeof text !== 'string' || !text.trim() || text.includes('\n\nФайл ') ||
      computer.localTask(text) || webAction) {
    if (direct && webAction?.autoSearch) throw Error('Для поиска используйте строку чата DEM.')
    if (direct) throw Error('Для этой задачи выберите основную модель. Данные не отправлены.')
    return { skip:true }
  }
  job = new AbortController()
  try {
    const prompt = browserPrompt({ direct, text, context:[] })
    const progress = status => emit({ status })
    // Only the optional helper has a short deadline. Direct chat can take longer.
    const signal = direct ? job.signal : AbortSignal.any([job.signal, AbortSignal.timeout(25000)])
    const answer = await askInBackground({ WebContentsView, session }, prompt, signal, progress)
    signal.throwIfAborted()
    return direct ? { reply:answer } : { advice:adviceText(answer) }
  } catch (error) {
    if (job.signal.aborted) throw Error('Остановлено')
    throw error
  } finally { job = null }
})
handle(
  'chat',
  async ({ id, model, history, system, folder, terminalCommand, webRequest, advice }) => {
    if (closing) throw Error('Окно закрывается')
    if (job || consoleSession.busy || studio?.busy)
      throw Error('Уже выполняется запрос или команда')

    if (folder && folder !== root) throw Error('Выберите папку проекта заново')
    const user = history.at(-1)
    if (user?.role !== 'user' || typeof user.content !== 'string')
      throw Error('Нет запроса пользователя')
    const manual = terminalCommand !== undefined
    // Web tasks cannot invoke project tools, terminal scripts or previous
    // chat history. Only the user's current instruction enters this path.
    const browse = !manual && webIntent(user.content)
    if (webRequest && !browse) throw Error('Некорректное задание браузера')
    if (browse) {
      job = new AbortController()
      try {
        const input = { profile:id, model, text:user.content, intent:browse }
        const answer = await web.run(input, job.signal)
        return { ...answer, done:true, profiles:accounts.visible() }
      } catch (e) {
        return { text:'', done:false, error:job.signal.aborted ? 'Остановлено' :
          e.name === 'TimeoutError' ? 'Истекло время поиска' : e.message, profiles:accounts.visible() }
      } finally { job = null }
    }
    job = new AbortController()
    try {
      return await runTurn(
        {
          accounts,
          consoleSession,
          emit,
          setApproval: (fn) => (approval = fn),
          getRoot: () => root,
          getTerminalDir: () => terminalDir,
          home: () => app.getPath('home'),
        },
        { id, model, history, system, folder, terminalCommand, advice, user, manual },
        job.signal,
      )
    } finally {
      job = null
      approval = null
    }
  },
)
// Older installed bootstraps do not acquire the lock before loading main.
if (!app.hasSingleInstanceLock?.() && !app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (win) {
      win.restore()
      win.focus()
    }
  })
  app
    .whenReady()
    .then(() => {
      const dir = app.getPath('userData')
      fs.mkdirSync(dir, { recursive: true })
      profileFile = path.join(dir, 'servers.json')
      historyStore = createHistory(dir)
      studio = startStudio(dir)
      web = createWebSession({
        WebContentsView, session, accounts, ask, emit,
        search:(...args) => searchYandex({ WebContentsView, session }, ...args),
        askAlice:(text, signal) => askInBackground({ WebContentsView, session }, text, signal),
      })
      profiles = load(profileFile, [])
      Menu.setApplicationMenu(null)
      session.defaultSession.setPermissionRequestHandler((wc, perm, cb) =>
        cb(false),
      )
      win = new BrowserWindow({
        title: 'DEM',
        width: 1320,
        height: 860,
        minWidth: 920,
        minHeight: 640,
        backgroundColor: '#141518',
        icon: path.join(__dirname, 'icon.png'),
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          additionalArguments: assetsFor() ? ['--dem-local-photo'] : [],
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webviewTag: false,
        },
      })
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (e) => e.preventDefault())
      function resetRenderer() {
        rendererLoaded = false
        web.stop()
        pendingClose?.finish('Окно закрылось до завершения сохранения')
        stop()
      }
      win.webContents.on('render-process-gone', resetRenderer)
      win.webContents.on('did-start-loading', resetRenderer)
      // A regular exit or update restart must finish queued writes first.
      let readyToClose = false
      win.on('close', async (event) => {
        if (readyToClose) return
        event.preventDefault()
        if (closing) return
        closing = true
        web.stop()
        win.setEnabled(false)
        stop()
        try {
          await finishRendererSave()
          await historyStore.flush()
        } catch (error) {
          restartOnClose = false
          win.setEnabled(true)
          const choice = await dialog.showMessageBox(win, {
            type: 'error',
            message: 'Не удалось сохранить историю',
            detail: error.message,
            buttons: ['Остаться', 'Закрыть без сохранения'],
            defaultId: 0,
            cancelId: 0,
          })
          if (choice.response !== 1) {
            closing = false
            return
          }
        }
        readyToClose = true
        win?.close()
      })
      win.on('closed', () => {
        web.stop()
        stop()
        win = null
        if (restartOnClose) app.relaunch()
        app.quit()
      })
      win.loadURL(page)
      win.webContents.once('did-finish-load', () => {
        updater = createUpdater({
          dir: path.join(dir, 'updates'),
          version: require('./package.json').version,
          electron: process.versions.electron,
          getToken: readUpdateToken,
        })
        try {
          updater.markGood()
        } catch (error) {
          updateState = { state: 'error', message: error.message }
        }
        if (app.isPackaged || process.env.DEM_UPDATE_DEV) {
          setTimeout(checkUpdates, 15000)
          updateTimer = setInterval(checkUpdates, 4 * 3600 * 1000)
          updateTimer.unref()
        }
      })
    })
    .catch((e) => {
      dialog.showErrorBox('DEM', e.message)
      app.quit()
    })
}

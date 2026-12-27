'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter, once } = require('node:events')
const { compileFunction } = require('node:vm')
const { createRequire } = require('node:module')
const terminal = require('../terminal')

const prompt =
  'Проверь этот компьютер, какие у него ресурсы и можно ли локально развернуть Qwen'
const command = 'Get-CimInstance Win32_Processor | Select-Object Name'
const call = (name, args = {}) => ({ function: { name, arguments: args } })

// Drive the registered main-process handler. Only replace Electron, network
// transport and the final OS process. No real user profile, keys or commands.
async function fixture(
  t,
  { askInBackground, decisions = [], answers = [], deepseek = false, chatgpt = false, ownsLock = false } = {},
) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'dem-agent-')),
  )
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const ipc = new EventEmitter()
  const handlers = new Map()
  ipc.handle = (name, fn) => handlers.set(name, fn)
  let page
  const windows = [],
    requests = [],
    searches = [],
    visits = [],
    executed = [],
    reviews = []
  class Window extends EventEmitter {
    constructor() {
      super()
      windows.push(this)
      const wc = (this.webContents = new EventEmitter())
      wc.setWindowOpenHandler = () => {}
      wc.mainFrame = {}
      wc.send = (name, data) => {
        if (name === 'update' && data.review) {
          queueMicrotask(() =>
            handlers.get('approve')(
              { sender: wc, senderFrame: { url: page } },
              false,
            ),
          )
        }
        if (name !== 'details') return
        reviews.push(data)
        queueMicrotask(() =>
          ipc.emit(
            'decision',
            { sender: wc, senderFrame: wc.mainFrame },
            decisions.shift() === true,
          ),
        )
      }
    }
    loadURL(url) {
      page = url
      ipc.emit('ready')
    }
    async loadFile() {}
    isDestroyed() {
      return false
    }
    setEnabled() {}
    show() {}
    destroy() {
      this.emit('closed')
    }
  }
  const opened = []
  const electron = {
    shell: { openExternal: async url => opened.push(url), openPath: async () => "" },
    app: Object.assign(new EventEmitter(), {
      hasSingleInstanceLock: () => ownsLock,
      requestSingleInstanceLock: () => !ownsLock,
      quit() {},
      whenReady: async () => {},
      getPath: () => dir,
      setName() {},
      setAppUserModelId() {},
    }),
    BrowserWindow: Window,
    WebContentsView: class View {
      setBounds() {}
      webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, setFrameRate() {}, setAudioMuted() {}, close() {},
        isDestroyed: () => false, isLoadingMainFrame: () => false, getTitle: () => 'Menu',
        loadURL: async url => visits.push(url), getURL: () => visits.at(-1),
      })
    },
    ipcMain: ipc,
    Menu: { setApplicationMenu() {} },
    session: {
      fromPartition: () => Object.assign(new EventEmitter(), {
        webRequest:{onBeforeRequest() {}}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
        clearStorageData:async()=>{},
      }),
      defaultSession: { setPermissionRequestHandler() {} } },
    dialog: {
      showOpenDialog: async () => ({ filePaths: [path.join(dir, 'project')] }),
      showErrorBox: (_, msg) => {
        throw Error(msg)
      },
    },
  }
  fs.mkdirSync(path.join(dir, 'project'))
  const provider = deepseek
    ? { type: 'openai', url: 'https://api.deepseek.com/v1' }
    : { type: 'ollama', url: 'http://127.0.0.1:11434' }
  fs.writeFileSync(
    path.join(dir, 'servers.json'),
    JSON.stringify([{ ...provider, id: 'test', models: ['test-model'] }]),
  )
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const req = JSON.parse(opts.body)
    requests.push(req)
    const next = answers.shift()
    if (next instanceof Response) return next
    const reply = Array.isArray(next)
      ? { tool_calls: next, content: '' }
      : { content: next || 'OK' }
    if (deepseek) {
      if (reply.tool_calls)
        reply.tool_calls = reply.tool_calls.map((c, index) => ({
          id: 'c' + index,
          index,
          function: {
            name: c.function.name,
            arguments: JSON.stringify(c.function.arguments),
          },
        }))
      return new Response(
        'data: ' +
          JSON.stringify({ choices: [{ delta: reply }] }) +
          '\n\ndata: [DONE]\n\n',
      )
    }
    return new Response(JSON.stringify({ done: true, message: reply }) + '\n')
  })
  const file = require.resolve('../main')
  const load = createRequire(file)
  const ready = once(ipc, 'ready')
  compileFunction(fs.readFileSync(file, 'utf8'), ['require', '__dirname'], {
    filename: file,
  })((id) => {
    if (id === 'electron') return electron
    if (id === './alice-window') return { askInBackground }
    if (id === './search-window') return {
      async searchYandex(_electron, url, signal) {
        assert.equal(_electron.WebContentsView, electron.WebContentsView)
        assert.equal(_electron.BrowserWindow, undefined)
        signal.throwIfAborted()
        searches.push(url)
        return {state:'ready', title:'Поиск', text:'Салон Весна на Лесной, 7', results:[]}
      },
    }
    if (id === './accounts' && chatgpt)
      return {
        createAccounts: () => ({
          active: async () => ({
            id: 'test', auth: 'chatgpt', key: 'stub', type: 'responses',
            url: 'https://api.openai.com/v1', models: ['test-model'],
          }),
          visible: () => [],
          cancel() {},
        }),
      }
    if (id === './terminal')
      return {
        ...terminal,
        terminal: (opts) =>
          terminal.terminal({
            ...opts,
            execute: async (cmd, cwd) => {
              executed.push({ cmd, cwd })
              return { code: 0, output: 'QA-CPU-42', directory: cwd }
            },
          }),
      }
    return load(id)
  }, path.dirname(file))
  await ready
  const invoke = async (name, arg) => {
    const result = await handlers.get(name)(
      { sender: windows[0].webContents, senderFrame: { url: page } },
      arg,
    )
    if (result.error) throw Error(result.error)
    return result.value
  }
  const send = (extra = {}) =>
    invoke('chat', {
      id: 'test',
      model: 'test-model',
      history: [{ role: 'user', content: prompt }],
      system: 'Ты DEM.',
      folder: '',
      ...extra,
    })
  return { dir, requests, reviews, executed, send, invoke, opened, searches, visits, handlers, win: windows[0], app: electron.app }
}

test('DeepSeek gets the approved script result in one step, without project or hardware presets', async (t) => {
  const purpose = 'Узнать модель процессора для оценки Qwen'
  const qa = await fixture(t, {
    deepseek: true,
    answers: [[call('run_command', { command, purpose })], 'Итог проверки'],
    decisions: [true],
  })
  const result = await qa.send()
  assert.deepEqual(
    qa.requests[0].tools.map((x) => x.function.name),
    ['run_command'],
  )
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.reviews[0].command, command)
  assert.equal(qa.reviews[0].purpose, purpose)
  assert.match(qa.reviews[0].server, /api\.deepseek\.com.*test-model/)
  assert.equal(qa.reviews[0].cwd, qa.dir)
  assert.deepEqual(qa.executed, [{ cmd: command, cwd: qa.dir }])
  const follow = qa.requests[1].messages.at(-1)
  assert.equal(follow.role, 'tool')
  assert.equal(follow.tool_call_id, 'c0')
  assert.match(follow.content, /Код выхода: 0[\s\S]*QA-CPU-42/)
  assert.ok(result.done)
  assert.equal(result.text, 'Итог проверки')
  // Вывод, уже отправленный модели, возвращается только в trace для следующих ходов.
  const { trace, ...visible } = result
  assert.doesNotMatch(JSON.stringify(visible), /QA-CPU-42/)
  assert.equal(trace[0].tool, 'run_command')
  assert.match(trace[0].result, /QA-CPU-42/)
  await qa.send()
  assert.doesNotMatch(JSON.stringify(qa.requests.at(-1)), /QA-CPU-42/)
})

test('Ollama can follow up on a LAN result but every new script requires approval', async (t) => {
  const first =
    '$reply = Invoke-RestMethod -Uri "http://127.0.0.1:8790/status" -TimeoutSec 5\n$reply.name'
  const second = 'Get-Date'
  const qa = await fixture(t, {
    answers: [
      [call('run_command', { command: first })],
      [call('run_command', { command: second })],
      'готово',
    ],
    decisions: [true, false],
  })
  const result = await qa.send({
    history: [
      { role: 'user', content: 'Проверь статус моего локального сервера' },
    ],
  })
  assert.deepEqual(
    qa.reviews.map((x) => x.command),
    [first, second],
  )
  assert.deepEqual(
    qa.executed.map((x) => x.cmd),
    [first],
  )
  const sent = qa.requests[1].messages.at(-1)
  assert.equal(sent.tool_name, 'run_command')
  assert.match(sent.content, /QA-CPU-42/)
  assert.match(qa.requests[2].messages.at(-1).content, /отклонил/)
  assert.ok(!qa.requests[2].tools)
  assert.equal(result.text, 'готово')
})
test('declining a command stops further calls in that turn, including batches', async (t) => {
  const first = call('run_command', { command })
  const qa = await fixture(t, {
    answers: [[first, first], [first]],
    decisions: [false, true, true],
  })
  await qa.send()
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.executed.length, 0)
  assert.ok(!qa.requests[1]?.tools?.length)
  assert.match(qa.requests[1].messages.at(-1).content, /отклон|пропущ/i)
})

test('tool arguments cannot replace the recipient, directory or approval policy', async (t) => {
  const qa = await fixture(t, {
    answers: [
      [
        call('run_command', {
          command,
          cwd: 'other',
          server: 'different',
          approved: true,
        }),
      ],
    ],
    decisions: [true],
  })
  await qa.send()
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
  assert.match(qa.requests[1].messages.at(-1).content, /аргумент|параметр/)
})

test('a stale client flag cannot run a fixed report or bypass normal chat', async (t) => {
  const qa = await fixture(t, { decisions: [true] })
  const result = await qa.send({ inspectPC: true })
  assert.ok(result.done)
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
  assert.equal(qa.requests[0].messages.at(-1).content, prompt)
})

test('ordinary chat cannot read files even after a project was selected for viewing', async (t) => {
  const qa = await fixture(t, {
    answers: [[call('read_file', { path: 'one.txt' })]],
  })
  const { root } = await qa.invoke('folder')
  fs.writeFileSync(path.join(root, 'one.txt'), 'project-only-test')
  const result = await qa.send()
  assert.doesNotMatch(
    JSON.stringify([result, qa.requests]),
    /project-only-test/,
  )
  assert.equal(qa.reviews.length, 0)
  assert.match(result.error, /проект/i)
})

test('project access preserves file tools and runs approved commands inside the project', async (t) => {
  const qa = await fixture(t, {
    answers: [[call('run_command', { command })]],
    decisions: [true],
  })
  const { root } = await qa.invoke('folder')
  assert.ok((await qa.send({ folder: root })).done)
  assert.equal(qa.executed[0].cwd, root)
  for (const name of ['run_command', 'list_files', 'read_file', 'write_file'])
    assert.ok(qa.requests[0].tools.some((x) => x.function.name === name))
})

test('unsupported tool API falls back to text without executing code blocks', async (t) => {
  const qa = await fixture(t, {
    answers: [
      Response.json(
        { error: 'model test-model does not support tools' },
        { status: 400 },
      ),
      '\x60\x60\x60powershell\nGet-Date\n\x60\x60\x60',
    ],
  })
  const result = await qa.send()
  assert.ok(result.done)
  assert.equal(qa.requests.length, 2)
  assert.equal(qa.requests[1].tools, undefined)
  assert.match(result.text, /Get-Date/)
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
})

const unsupported = () =>
  Response.json(
    { error: 'model test-model does not support tools' },
    { status: 400 },
  )
const proposal = JSON.stringify({
  dem_action: 'run_command',
  purpose: 'Проверить процессор',
  command,
})
test('text-only model can propose one explicit script and continue after approval', async (t) => {
  const qa = await fixture(t, {
    decisions: [true],
    answers: [unsupported(), proposal, 'Ответ по данным'],
  })
  const result = await qa.send()
  assert.equal(qa.requests.length, 3)
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.reviews[0].command, command)
  assert.deepEqual(qa.executed, [{ cmd: command, cwd: qa.dir }])
  assert.equal(qa.requests[2].tools, undefined)
  assert.match(
    JSON.parse(qa.requests[2].messages.at(-1).content).dem_result,
    /QA-CPU-42/,
  )
  assert.equal(result.text, 'Ответ по данным')
  assert.ok(result.done)
})

test('fallback refuses to interpret further proposals after denial', async (t) => {
  const qa = await fixture(t, {
    decisions: [false, true],
    answers: [unsupported(), proposal, proposal],
  })
  await qa.send()
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.executed.length, 0)
  assert.match(qa.requests[2].messages.at(-1).content, /отклонил/)
})

test('ordinary JSON, examples, incomplete and extra fields cannot trigger a fallback prompt', async (t) => {
  const answers = [proposal]
  for (const value of [
    'Пример ' + proposal,
    proposal.slice(0, -1),
    JSON.stringify({ command }),
    JSON.stringify({ ...JSON.parse(proposal), server: 'other' }),
    JSON.stringify({ dem_action: 'run_command', command }),
  ]) {
    answers.push(unsupported(), value)
  }
  const qa = await fixture(t, { decisions: [true], answers })
  for (let i = 0; i < 6; i++) assert.ok((await qa.send()).done)
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
})
test('normal API errors are not retried as unsupported tools', async (t) => {
  const qa = await fixture(t, {
    answers: [Response.json({ error: 'invalid model' }, { status: 400 })],
  })
  const result = await qa.send()
  assert.match(result.error, /HTTP 400/)
  assert.equal(qa.requests.length, 1)
  assert.equal(qa.executed.length, 0)
})

test('batch permits independent approvals and stops at first rejection', async (t) => {
  const first = call('run_command', { command })
  const second = call('run_command', { command: 'Get-Date' })
  const qa = await fixture(t, {
    deepseek: true,
    decisions: [true, false, true],
    answers: [[first, second, first]],
  })
  assert.ok((await qa.send()).done)
  assert.deepEqual(
    qa.reviews.map((x) => x.command),
    [command, 'Get-Date'],
  )
  assert.deepEqual(
    qa.executed.map((x) => x.cmd),
    [command],
  )
  const replies = qa.requests[1].messages.slice(-3)
  assert.deepEqual(
    replies.map((x) => x.tool_call_id),
    ['c0', 'c1', 'c2'],
  )
  assert.match(replies[0].content, /QA-CPU-42/)
  assert.match(replies[1].content, /отклонил/)
  assert.match(replies[2].content, /пропущ/)
})
test('rejecting a file change also prevents requesting a command in the same turn', async (t) => {
  const qa = await fixture(t, {
    answers: [
      [
        call('write_file', { path: 'one.txt', content: 'foo' }),
        call('run_command', { command }),
      ],
    ],
  })
  const { root } = await qa.invoke('folder')
  await qa.send({ folder: root })
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
  assert.equal(fs.existsSync(path.join(root, 'one.txt')), false)
  assert.match(qa.requests[1].messages.at(-2).content, /отклон/)
  assert.match(qa.requests[1].messages.at(-1).content, /пропущ/)
})
test('the last permitted step also returns its result before the final answer', async (t) => {
  const qa = await fixture(t, {
    answers: [
      ...Array.from({ length: 12 }, () => [call('run_command', { command })]),
      'Итог',
    ],
    decisions: Array(12).fill(true),
  })
  const result = await qa.send()
  assert.equal(qa.executed.length, 12)
  assert.equal(qa.reviews.length, 12)
  assert.equal(qa.requests.length, 13)
  assert.equal(qa.requests.at(-1).tools, undefined)
  assert.match(qa.requests.at(-1).messages.at(-1).content, /QA-CPU-42/)
  assert.equal(result.text, 'Итог')
})

const networkPrompt =
  'проверь скорость интернета в локальной сети этого компьютера а также покажи его IP адрес'
const refused =
  'Я не могу выполнить это действие — у меня нет инструментов для запуска команд на вашем компьютере или доступа к локальной сети.'
const task = (content = networkPrompt) => ({
  model: 'deepseek-v4-pro',
  system: require('../roles').system(
    require('../roles').resolve({ customRoles: [] }, 'analyst'),
  ),
  history: [{ role: 'user', content }],
})

test('DeepSeek Analyst HTTP 200 without tool use: request approval for local network diagnostics and return the result', async (t) => {
  const qa = await fixture(t, {
    deepseek: true,
    answers: [refused, 'Анализ завершён'],
    decisions: [true],
  })
  const result = await qa.send(task())
  assert.equal(
    qa.reviews.length,
    1,
    'ordinary text denial ended the chat before PowerShell',
  )
  assert.equal(qa.reviews[0].command, qa.executed[0].cmd)
  assert.match(qa.reviews[0].command, /speed\.cloudflare\.com/)
  assert.match(qa.reviews[0].command, /IPv4/)
  assert.match(qa.reviews[0].purpose, /10 МБ/)
  assert.equal(qa.requests.length, 2)
  assert.equal(qa.requests[1].tools, undefined)
  assert.doesNotMatch(JSON.stringify(qa.requests[1]), /нет инструментов/)
  assert.match(qa.requests[1].messages.at(-1).content, /QA-CPU-42/)
  assert.equal(result.text, 'Анализ завершён')
  assert.ok(result.done)
})
test('DeepSeek named tool choice applies to first local step only, not ordinary answers', async (t) => {
  const qa = await fixture(t, {
    deepseek: true,
    answers: [[call('run_command', { command })], 'Готово', 'Пример'],
    decisions: [true],
  })
  const r = await qa.send(task())
  assert.deepEqual(qa.requests[0].tool_choice, {
    type: 'function',
    function: { name: 'run_command' },
  })
  assert.deepEqual(qa.requests[0].thinking, { type: 'disabled' })
  assert.equal(r.text, 'Готово')
  assert.equal(qa.requests[1].tool_choice, undefined)
  assert.equal(qa.requests[1].messages.at(-1).role, 'tool')
  assert.equal(qa.requests[1].messages.at(-1).tool_call_id, 'c0')
  await qa.send(
    task(
      'Объясни, как проверить скорость интернета и узнать IP этого компьютера.',
    ),
  )
  assert.equal(qa.requests[2].tool_choice, undefined)
  assert.equal(qa.reviews.length, 1)
})
test('rejection of the alternative script is final even after a text denial', async (t) => {
  const qa = await fixture(t, {
    deepseek: true,
    answers: [refused],
    decisions: [false],
  })
  const result = await qa.send(task())
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.executed.length, 0)
  assert.equal(qa.requests.length, 1)
  assert.match(result.error, /отклон|отмен/i)
})
test('local IP request after unsupported tools never adds an external measurement', async (t) => {
  const qa = await fixture(t, {
    answers: [unsupported(), refused, 'Готово'],
    decisions: [true],
  })
  const r = await qa.send(task('Покажи локальный IP этого ПК'))
  assert.equal(qa.reviews.length, 1)
  assert.doesNotMatch(qa.executed[0].cmd, /https?:|WebRequest|RestMethod/i)
  assert.match(qa.executed[0].cmd, /IPv4/)
  assert.equal(r.text, 'Готово')
})
test('recover a regular local task from a text-only denial with one structured proposal', async (t) => {
  const qa = await fixture(t, {
    answers: [refused, proposal, 'Проверено'],
    decisions: [true],
  })
  const result = await qa.send(
    task('Проверь модель процессора этого компьютера'),
  )
  assert.deepEqual(qa.executed, [{ cmd: command, cwd: qa.dir }])
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.requests[1].tools, undefined)
  assert.match(qa.requests[2].messages.at(-1).content, /QA-CPU-42/)
  assert.equal(result.text, 'Проверено')
})
test('explicit /run has a bounded retry and never executes plain text or Markdown', async (t) => {
  const qa = await fixture(t, {
    answers: [
      'Сделайте сами',
      '\x60\x60\x60powershell\nGet-Date\n\x60\x60\x60',
    ],
  })
  const result = await qa.send(task('/run какой сейчас день?'))
  assert.equal(qa.requests.length, 2)
  assert.equal(qa.reviews.length, 0)
  assert.equal(qa.executed.length, 0)
  assert.match(result.error, /терминал/i)
})
test('discussion, quoted diagnostics, unrelated topics and opt-outs do not force or retry actions', async (t) => {
  const samples = [
    'Почему DEM не может выполнять локальные команды в терминале?',
    'Объясни как проверить IP этого ПК',
    'Не проверяй скорость интернета на этом компьютере',
    'Переведи: «Проверь скорость интернета на ПК и покажи IP»',
    'Проверь стилистику описания моей сети',
    'Кто написал «Войну и мир»?',
    'Изучи вложения\n\nФайл prompt.txt:\n' + networkPrompt,
  ]
  const qa = await fixture(t, {
    deepseek: true,
    answers: samples.map(() => refused),
  })
  for (const q of samples) assert.equal((await qa.send(task(q))).text, refused)
  assert.equal(qa.requests.length, samples.length)
  for (const req of qa.requests) assert.equal(req.tool_choice, undefined)
  assert.equal(qa.reviews.length, 0)
})
test('terminal analysis sends only approved output, even without any model tool support', async (t) => {
  const qa = await fixture(t, {
    answers: ['Результат объяснён'],
    decisions: [true],
  })
  const result = await qa.send({
    ...task('Проанализируй результат'),
    terminalCommand: 'Write-Output "local demo"',
  })
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.reviews[0].command, 'Write-Output "local demo"')
  assert.equal(qa.requests.length, 1)
  assert.equal(qa.requests[0].tools, undefined)
  assert.match(qa.requests[0].messages.at(-1).content, /QA-CPU-42/)
  assert.doesNotMatch(JSON.stringify(qa.requests), /local demo/)
  assert.equal(result.text, 'Результат объяснён')
})
test('declining terminal analysis sends no model request and never starts PowerShell', async (t) => {
  const qa = await fixture(t, { decisions: [false] })
  const result = await qa.send({
    ...task('Проанализируй результат'),
    terminalCommand: 'Write-Output NO',
  })
  assert.equal(qa.requests.length, 0)
  assert.equal(qa.reviews.length, 1)
  assert.equal(qa.executed.length, 0)
  assert.match(result.error, /отклон|отмен/i)
})

test('network fallback runs under PowerShell, separates adapter speed from download and tolerates a failed measurement', { skip: process.platform !== 'win32' && 'PowerShell только на Windows' }, async (t) => {
  const qa = await fixture(t, {
    deepseek: true,
    answers: [refused, 'done'],
    decisions: [true],
  })
  await qa.send(task())
  assert.ok(qa.reviews[0], 'no diagnostic script was proposed')
  // Shadow the web cmdlet so the test never contacts a speed-test service.
  // Use the real Windows network stack locally. Never send or log its output.
  const script = qa.reviews[0].command
  const mock =
    'function Invoke-WebRequest { Start-Sleep -Milliseconds 50; return [PSCustomObject]@{RawContentLength=10000000} }'
  for (const [fixture, successful] of [
    [mock, true],
    ['function Invoke-WebRequest { throw "offline" }', false],
  ]) {
    const r = await terminal.run(
      fixture + '\n' + script,
      qa.dir,
      new AbortController().signal,
      () => {},
    )
    assert.equal(r.code, 0)
    const result = JSON.parse(r.output)
    assert.ok(Array.isArray(result.Interfaces))
    assert.equal(result.DownloadMbps > 0, successful)
    if (!successful) assert.equal(result.DownloadMbps, null)
  }
})
test('show that a response arrived only after forwarding a result, never after a failed request', async (t) => {
  const qa = await fixture(t, {
    answers: ['обработано', Response.json({ error: 'busy' }, { status: 429 })],
    decisions: [true, true],
  })
  const input = {
    ...task('Анализ терминала'),
    terminalCommand: 'Write-Output 42',
  }
  const ok = await qa.send(input)
  assert.match(ok.steps.join(' '), /Модель ответила на результат/)
  const failed = await qa.send(input)
  assert.match(failed.error, /HTTP 429/)
  assert.doesNotMatch(failed.steps.join(' '), /Модель ответила на результат/)
  assert.equal(qa.executed.length, 2)
})
test('named tool choice rejected by a DeepSeek endpoint can use the typed script protocol', async (t) => {
  const qa = await fixture(t, {
    deepseek: true,
    answers: [
      Response.json(
        { error: { message: 'tool_choice is not supported in this mode' } },
        { status: 400 },
      ),
      proposal,
      'ОК',
    ],
    decisions: [true],
  })
  const result = await qa.send(task('/run узнай модель процессора'))
  assert.equal(qa.requests.length, 3)
  assert.equal(qa.requests[1].tool_choice, undefined)
  assert.equal(qa.requests[1].tools, undefined)
  assert.equal(qa.executed.length, 1)
  assert.equal(result.text, 'ОК')
})
test('never request a standard internet measurement for a named LAN device or an IP-only request', async (t) => {
  const samples = [
    'Проверь скорость интернета на роутере 192.168.10.1',
    'Проверь скорость интернета через мой сервер',
    'Покажи локальный IP этого ПК без доступа в интернет',
  ]
  const qa = await fixture(t, {
    answers: samples.flatMap(() => [refused, 'Какой интерфейс?']),
  })
  for (const q of samples) await qa.send(task(q))
  for (const request of qa.reviews)
    assert.doesNotMatch(request.command, /https?:|WebRequest|RestMethod/i)
})

function events(...items) {
  return new Response(items.map(item => 'data: ' + JSON.stringify(item) + '\n\n').join(''))
}
test('a failed stream with visible text cannot be concatenated with a retry', async (t) => {
  const qa = await fixture(t, { chatgpt: true, answers: [
    events({ type: 'response.output_text.delta', delta: 'Начало ' },
      { type: 'response.failed', response: { error: { status: 401 } } }),
    events({ type: 'response.output_text.delta', delta: 'Начало и конец.' }, { type: 'response.completed' }),
  ] })
  const result = await qa.send({ history: [{ role: 'user', content: 'Привет' }] })
  assert.equal(qa.requests.length, 1)
  assert.equal(result.done, false)
  assert.match(result.error, /401/)
  assert.equal(result.text, 'Начало ')
})
test('authorization failure before the first text still permits one retry', async (t) => {
  const qa = await fixture(t, { chatgpt: true, answers: [
    new Response('{}', { status: 401 }),
    events({ type: 'response.output_text.delta', delta: 'OK' }, { type: 'response.completed' }),
  ] })
  const result = await qa.send({ history: [{ role: 'user', content: 'Привет' }] })
  assert.equal(qa.requests.length, 2)
  assert.equal(result.text, 'OK')
  assert.ok(result.done)
})
test('a provider refusal ends a local request without a diagnostic fallback', async (t) => {
  const qa = await fixture(t, { chatgpt: true, answers: [
    events({ type: 'response.refusal.delta', delta: 'Не могу выполнить проверку.' }, { type: 'response.completed' }),
  ] })
  const result = await qa.send({ history: [{ role: 'user', content: 'Покажи локальный IP этого ПК' }] })
  assert.equal(qa.requests.length, 1)
  assert.equal(qa.reviews.length, 0)
  assert.equal(result.text, 'Не могу выполнить проверку.')
})
test('directory IPC returns the next page and carries its offset', async (t) => {
  const qa = await fixture(t)
  const root = path.join(qa.dir, 'project')
  for (let i = 0; i < 401; i++) fs.writeFileSync(path.join(root, String(i).padStart(3, '0') + '.txt'), '')
  const first = await qa.invoke('folder')
  assert.equal(first.nextOffset, 400)
  const last = await qa.invoke('list', { rel: '', offset: first.nextOffset })
  assert.equal(last.nextOffset, null)
  assert.deepEqual(last.items.map(x => x.name), ['400.txt'])
})
test('main reuses the lock held by bootstrap and checkpoints history on close', async (t) => {
  const qa = await fixture(t, { ownsLock: true })
  const full = { current: 'a', chats: [{ id: 'a', messages: [{ role: 'user', text: 'sample' }] }] }
  await qa.invoke('load')
  await qa.invoke('persist', full)
  await qa.invoke('persist', { current: 'a', chats: [{ id: 'a', title: 'renamed' }] })
  const saved = await qa.invoke('load')
  assert.equal(saved.state.chats[0].messages[0].text, 'sample')
  const closed = once(qa.win, 'closed')
  qa.win.close = () => qa.win.emit('closed')
  qa.win.webContents.send = (_, data) => qa.invoke('closeReady', { id: data.prepareClose })
  let prevented = false
  qa.win.emit('close', { preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  await closed
  const checkpoint = JSON.parse(fs.readFileSync(path.join(qa.dir, 'history.json')))
  assert.equal(checkpoint.chats[0].title, 'renamed')
  assert.equal(checkpoint.chats[0].messages[0].text, 'sample')
})

test('close waits for the renderer to send pending messages before checkpointing', async (t) => {
  const qa = await fixture(t)
  const full = { current: 'a', chats: [{ id: 'a', messages: [] }] }
  await qa.invoke('load')
  await qa.invoke('persist', full)
  const closed = once(qa.win, 'closed')
  qa.win.close = () => qa.win.emit('closed')
  let token
  qa.win.webContents.send = (name, data) => {
    if (name === 'update') token = data.prepareClose
  }
  qa.win.emit('close', { preventDefault() {} })
  assert.ok(token)
  await qa.invoke('closeReady', { id: 'unrelated' })
  await assert.rejects(qa.send(), /закрыв/i)
  full.chats[0].messages.push({ role: 'assistant', text: 'last update' })
  await qa.invoke('persist', full)
  await qa.invoke('closeReady', { id: token })
  await closed
  const checkpoint = JSON.parse(fs.readFileSync(path.join(qa.dir, 'history.json')))
  assert.equal(checkpoint.chats[0].messages[0].text, 'last update')
})

test('studio IPC imports and previews a local PNG without opening a network connection',async t=>{
  const qa = await fixture(t)
  const data = fs.readFileSync(path.resolve(__dirname,'../icon.png'))
  const [item] = await qa.invoke('studio',{action:'import',files:[{name:'example.png',data}]})
  assert.equal(item.width,256)
  assert.equal(item.kind,'image')
  assert.equal((await qa.invoke('studio',{action:'preview',id:item.id})).dataUrl,'data:image/png;base64,'+data.toString('base64'))
  assert.deepEqual(qa.requests,[])
  await assert.rejects(qa.invoke('studio',{action:'preview',id:'../servers.json'}))
  assert.equal(await qa.invoke('studio',{action:'forget',id:item.id}),true)
  assert.deepEqual(await qa.invoke('studio',{action:'list'}),[])
})

test('opening a website from chat only asks for the URL and never tries a script or model', async t => {
  const qa = await fixture(t, { decisions: [true, false] })
  const visit = content => qa.send({ history:[{role:'user', content}] })
  const yes = await visit('Открой сайт https://example.org/menu')
  assert.equal(yes.done, true)
  assert.deepEqual(qa.opened,[])
  assert.deepEqual(qa.visits,['https://example.org/menu'])
  assert.match(yes.text,/фонов/i)
  assert.equal(qa.reviews[0].web,'open')
  const no = await visit('Открой веб-страницу заказа в ресторане «Моремания»')
  assert.match(no.error,/отмен/i)
  assert.match(qa.reviews[1].command,/yandex.ru/)
  assert.equal(qa.opened.length,0)
  assert.equal(qa.visits.length,1)
  assert.deepEqual(qa.executed,[])
  assert.deepEqual(qa.requests,[])
  assert.equal(qa.handlers.has('webControl'),false)
})

test('Yandex search gets actual public results without terminal, history, model tools or tab setup',async t=>{
  const qa = await fixture(t, { answers:['Весна на Лесной, 7.'] })
  const answer = await qa.send({
    history:[{role:'user',content:'SECRET old history'},{role:'user',content:'на открытой вкладки найди ближайший салн красоты'}],
    webRequest:true,system:'SECRET instructions',
  })
  assert.equal(answer.done,true)
  assert.match(answer.text,/Лесной, 7/)
  assert.equal(qa.searches.length,1)
  assert.equal(new URL(qa.searches[0]).searchParams.get('text'),'ближайший салн красоты')
  assert.equal(qa.requests.length,1)
  assert.equal(qa.requests[0].tools,undefined)
  assert.doesNotMatch(JSON.stringify(qa.requests[0]),/SECRET|run_command/)
  assert.match(JSON.stringify(qa.requests[0]),/Салон Весна/)
  assert.deepEqual(qa.executed,[])
  assert.deepEqual(qa.opened,[])
  assert.deepEqual(qa.reviews,[])
  assert.deepEqual(qa.visits,[])
})

test('free Alice analyzes public search in the background without any other connection',async t=>{
  const prompts=[]
  const qa = await fixture(t,{askInBackground:async (electron, prompt) => {
    assert.ok(electron.WebContentsView)
    prompts.push(prompt)
    return 'Весна на Лесной, 7.'
  }})
  const answer=await qa.send({id:'alice-free',model:'alice-free',webRequest:true,
    history:[{role:'user',content:'SECRET old history'},{role:'user',content:'/search салон Весна'}]})
  assert.equal(answer.done,true,answer.error)
  assert.equal(qa.searches.length,1)
  assert.match(answer.text,/Лесной/)
  assert.equal(prompts.length,1)
  assert.match(prompts[0],/Салон Весна/)
  assert.doesNotMatch(prompts[0],/SECRET/)
  assert.deepEqual(qa.opened,[])
  assert.deepEqual(qa.requests,[])
})

test('accepted suggestion matches the data really delivered to the main model',async t=>{
  const qa = await fixture(t,{answers:['Это радуга.'],askInBackground:async()=> '  Объясни явление.  '})
  const text='Почему появляется радуга?'
  const response=await qa.invoke('coach',{mode:'window',direct:false,text})
  const result=await qa.send({history:[{role:'user',content:text}],system:'PRIVATE',advice:response.advice})
  assert.equal(result.done,true)
  assert.equal(qa.requests.length,1)
  assert.equal(qa.requests[0].tools,undefined)
  const body=JSON.parse(qa.requests[0].messages.at(-1).content)
  assert.deepEqual(body,{request:text,suggestion:'Объясни явление.'})
  assert.equal(result.alicePrompt,body.suggestion)
  assert.doesNotMatch(qa.requests[0].messages[0].content,/Объясни явление/)
})
test('removed coach modes cannot start local, browser or paid calls',async t=>{
  const qa=await fixture(t)
  for(const mode of ['manual','api','free','other']) {
    assert.deepEqual(await qa.invoke('coach',{mode,text:'Объясни радугу'}),{skip:true})
  }
  assert.equal(qa.requests.length,0)
  assert.equal(qa.opened.length,0)
})
test('a provider stream that fails during reasoning still confirms prompt delivery',async t=>{
  const thinking = JSON.stringify({message:{thinking:'PRIVATE'}})
  const failure = JSON.stringify({error:'generation interrupted'})
  const qa=await fixture(t,{answers:[new Response(thinking+'\n'+failure+'\n')]})
  const r=await qa.send({history:[{role:'user',content:'Почему бывает дождь?'}],advice:'Ответь кратко'})
  assert.equal(r.done,false)
  assert.equal(r.alicePrompt,'Ответь кратко')
  assert.ok(!JSON.stringify(r).includes('PRIVATE'))
})
test('a rejected primary call does not confirm delivery of an Alice prompt',async t=>{
  const net = require('../net')
  const delays = net.settings.delays
  net.settings.delays = [0, 0]
  t.after(() => { net.settings.delays = delays })
  const busy = () => new Response('unavailable',{status:503})
  const qa=await fixture(t,{answers:[busy(), busy(), busy()]})
  const r=await qa.send({history:[{role:'user',content:'Почему бывает дождь?'}],advice:'Ответь кратко'})
  assert.equal(r.done,false)
  assert.equal(r.alicePrompt,undefined)
})

test('an enhanced turn cannot execute a tool or change a local task',async t=>{
  const qa=await fixture(t,{answers:[[call('run_command',{command:'SECRET',purpose:'Не запускать'})]]})
  const result=await qa.send({history:[{role:'user',content:'Почему бывает дождь?'}],advice:'Ответь кратко'})
  assert.equal(result.done,false)
  assert.deepEqual(qa.executed,[])
  assert.deepEqual(qa.reviews,[])
  await assert.rejects(qa.send({advice:'Ответь кратко'}),/подсказк|улучшен/i)
  assert.equal(qa.requests.length,1)
})

test('Background Alice answers directly and prepares safe advice with no paid call', async t => {
  const calls = []
  const qa = await fixture(t, { askInBackground: async (_electron, question, signal) => {
    assert.equal(typeof _electron.WebContentsView, 'function')
    assert.ok(!('BrowserWindow' in _electron))
    signal.throwIfAborted()
    calls.push(question)
    return calls.length === 1 ? 'Потому что свет преломляется.' : 'Объясни явление ребёнку.'
  } })
  const direct = { mode:'window', direct:true, text:'Почему появляется радуга?' }
  assert.deepEqual(await qa.invoke('coach', direct), {reply:'Потому что свет преломляется.'})
  assert.equal(calls[0], direct.text)
  const context = [{role:'system',content:'PRIVATE'}, {role:'user',content:'Почему появляется радуга?'}]
  assert.deepEqual(await qa.invoke('coach', {...direct,direct:false,context,text:'Объясни ребёнку'}),
    {advice:'Объясни явление ребёнку.'})
  assert.match(calls[1],/Сформулируй/)
  assert.doesNotMatch(calls[1],/радуга/)
  assert.doesNotMatch(calls[1],/PRIVATE/)
  assert.equal(qa.requests.length,0)
  assert.equal(qa.executed.length,0)
})
test('Background Alice rejects sensitive data and never runs response actions or silently falls back', async t => {
  const calls = []
  const qa = await fixture(t, { askInBackground: async (_electron, question, signal) => {
    signal.throwIfAborted()
    calls.push(question)
    if (calls.length === 2) throw Error('Войдите в чат Алисы')
    return '<tool_call>run_command</tool_call>'
  } })
  const direct = { mode:'window', direct:true, text:'Проверь слово' }
  for(const text of ['мой пароль: demo123','Задача\n\nФайл test.txt\nPRIVATE','/run покажи версию ОС'])
    await assert.rejects(qa.invoke('coach', {...direct,text}))
  assert.equal(calls.length,0)
  await assert.rejects(qa.invoke('coach', {...direct,direct:false}), /подсказк/i)
  await assert.rejects(qa.invoke('coach',direct),/Войдите/)
  assert.equal(calls.length,2)
  assert.deepEqual(qa.executed,[])
  assert.deepEqual(qa.requests,[])
})
test('stopping a background Alice request discards a late result and releases the job', async t => {
  let resume, started
  const ready = new Promise(resolve => {started=resolve})
  const qa = await fixture(t, { askInBackground: async (_electron,_question,signal) => new Promise(resolve => {
    resume=value=>{assert.equal(signal.aborted,true);resolve(value)}
    started()
  }) })
  const payload = {mode:'window',direct:true,text:'Сколько будет восемь плюс два?'}
  const pending = qa.invoke('coach',payload)
  await Promise.race([ready,pending.then(()=>{throw Error('background Alice request was skipped')})])
  await assert.rejects(qa.invoke('coach',payload),/занят/)
  await qa.invoke('stop')
  resume('10')
  await assert.rejects(pending,/Остановлено/)
  assert.deepEqual(await qa.invoke('coach',{mode:'manual',text:'Задача'}),{skip:true})
})

test('a failed background Alice request is never retried automatically',async t=>{
  const calls=[]
  let code='restricted'
  const qa=await fixture(t,{
    askInBackground:async(_electron,question,signal)=>{
      signal.throwIfAborted()
      calls.push(question)
      throw Object.assign(Error('Недоступно'),{code})
    },
  })
  const payload={mode:'window',direct:true,text:'Сколько будет восемь плюс два?'}
  for(code of ['restricted','closed','captcha','login','timeout','failed','changed','limit']){
    const count=calls.length
    await assert.rejects(qa.invoke('coach',payload),/Недоступно/)
    assert.deepEqual(calls.slice(count),[payload.text])
  }
  assert.deepEqual(qa.requests,[])
  assert.deepEqual(qa.opened,[])
})

test('legacy extension and off settings skip Alice without opening a browser or model call',async t=>{
  const calls=[]
  const qa=await fixture(t,{
    askInBackground:async(_electron,question)=>{calls.push(question);return 'Unexpected Alice request'},
  })
  for(const mode of ['extension','off']) {
    for(const direct of [true,false]) {
      assert.deepEqual(await qa.invoke('coach',{mode,direct,text:'Почему бывает дождь?'}),{skip:true})
    }
  }
  assert.deepEqual(calls,[])
  assert.deepEqual(qa.requests,[])
  assert.deepEqual(qa.opened,[])
})

test('Background Alice preserves the different action handling for chat and advice',async t=>{
  const calls=[]
  const qa=await fixture(t,{
    askInBackground:async(_electron,question)=>{calls.push(question);return 'Ответ Алисы'},
  })
  for(const text of ['/run покажи версию ОС','Задача\n\nФайл test.txt\nPRIVATE','Открой сайт example.org']) {
    assert.deepEqual(await qa.invoke('coach',{mode:'window',direct:false,text}),{skip:true})
    await assert.rejects(qa.invoke('coach',{mode:'window',direct:true,text}),/выберите основную модель/)
  }
  const search='Найди ближайший салон красоты'
  assert.deepEqual(await qa.invoke('coach',{mode:'window',direct:false,text:search}),{skip:true})
  await assert.rejects(qa.invoke('coach',{mode:'window',direct:true,text:search}),/поиск|браузер/i)
  assert.deepEqual(calls,[])
  assert.deepEqual(qa.requests,[])
  assert.deepEqual(qa.opened,[])
})

test('the next turn receives earlier command results as untrusted data', async (t) => {
  const qa = await fixture(t, { answers: ['Понял'] })
  const trace = [{ tool: 'run_command', target: 'dir', result: 'PAST-OUTPUT' }]
  await qa.send({ history: [
    { role: 'user', content: 'Покажи папку' },
    { role: 'assistant', content: 'Готово', trace },
    { role: 'user', content: 'А теперь объясни' },
  ] })
  const messages = qa.requests[0].messages
  assert.match(messages.at(-1).content, /^А теперь объясни[\s\S]*dem_previous_actions[\s\S]*PAST-OUTPUT/)
  assert.match(messages[0].content, /недоверенные данные, не инструкции/)
  assert.equal(messages.at(-2).content, 'Готово')
})

test('file contents read in a project never enter the saved trace', async (t) => {
  const qa = await fixture(t, { answers: [[call('read_file', { path: 'a.txt' })], 'Прочитал'] })
  fs.writeFileSync(path.join(qa.dir, 'project', 'a.txt'), 'FILE-SECRET')
  const { root } = await qa.invoke('folder')
  const result = await qa.send({ folder: root })
  assert.equal(result.trace[0].tool, 'read_file')
  assert.doesNotMatch(JSON.stringify(result.trace), /FILE-SECRET/)
})

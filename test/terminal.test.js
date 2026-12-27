const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { terminal, run } = require('../terminal')
const cwd = fs.realpathSync(__dirname)
const command = 'Write-Output "Привет"'
const opts = { command, cwd, server: 'local' }
const emit = () => {}
test('No execution without exact confirmation, including stale or concurrent decisions', async () => {
  let called = 0,
    resolve
  const term = terminal({
    emit,
    ask: () => new Promise((r) => (resolve = r)),
    execute: () => {
      called++
      throw Error('unexpected')
    },
  })
  for (const denial of [false, null, 1, 'yes', true]) {
    const pending = term.request(opts)
    await assert.rejects(term.request(opts), /занят/)
    if (denial === true) term.stop()
    resolve(denial)
    assert.match((await pending).summary, /отклонил/)
  }
  assert.equal(called, 0)
})
test('Unsafe display text is rejected before approval', async () => {
  const t = terminal({ emit, ask: () => assert.fail() })
  for (const s of ['', '\u202eabc', 'a\0b', 'a\rb', 'X'.repeat(4097)])
    await assert.rejects(t.request({ ...opts, command: s }), /4096/)
})
test('one combined approval returns errors too, while manual commands stay local', async () => {
  const asks = []
  const term = terminal({
    emit,
    ask: (details) => {
      asks.push(details)
      return true
    },
    execute: async () => ({ code: 7, output: 'test error', directory: cwd }),
  })
  const result = await term.request(opts)
  assert.equal(asks.length, 1)
  assert.equal(asks[0].server, 'local')
  assert.equal(result.share, 'test error')
  assert.match(result.summary, /Код выхода: 7/)
  assert.equal((await term.request({ command, cwd })).share, '')
  assert.equal(asks.length, 2)
  assert.ok(!asks[1].server)
})

test('output to the model is bounded, masks common credentials, and excludes private keys', async () => {
  let output =
    'Bearer sample-123\nAPI_KEY=example-456\n{"password":"example-789"}\n' +
    'x'.repeat(20000) +
    'END'
  const term = terminal({
    emit,
    ask: () => true,
    execute: async () => ({ output, code: 0 }),
  })
  const result = await term.request(opts)
  assert.doesNotMatch(result.share, /sample-123|example-456|example-789/)
  assert.match(result.share, /END$/)
  assert.match(result.share, /сокращён/)
  assert.ok(result.share.length <= 16000)
  output = '-----BEGIN PRIVATE KEY-----\nQA-TEST\n-----END PRIVATE KEY-----'
  const blocked = await term.request(opts)
  assert.doesNotMatch(blocked.share, /QA-TEST/)
  assert.match(blocked.share, /скрыт/i)
})

test('stopping an approved script does not forward partial output', async () => {
  const term = terminal({
    emit,
    ask: () => true,
    execute: async () => {
      term.stop()
      return { output: 'partial sample', code: 1 }
    },
  })
  const result = await term.request(opts)
  assert.equal(result.share, '')
  assert.ok(result.declined)
})

test('invalid purpose cannot alter the confirmation display', async () => {
  const term = terminal({ emit, ask: () => assert.fail() })
  for (const purpose of ['\u202edemo', 'first\nsecond', 42, 'x'.repeat(241)]) {
    await assert.rejects(term.request({ ...opts, purpose }), /цель|описание/i)
  }
})
test('PowerShell: UTF-8 output, stderr, cwd and exit codes', { skip: process.platform !== 'win32' && 'PowerShell только на Windows' }, async () => {
  const call = (s) => run(s, cwd, new AbortController().signal, emit)
  const data = await call(command + '; Set-Location ..')
  assert.equal(data.output.trim(), 'Привет')
  assert.equal(data.directory, path.dirname(cwd))
  assert.equal(data.code, 0)
  assert.equal((await call('exit 9')).code, 9)
  assert.equal((await call('Get-Item missingfile_498034')).code, 1)
  assert.match((await call('throw "ошибка"')).output, /ошибка/)
})
test('PowerShell: cancel real process and timeout', { skip: process.platform !== 'win32' && 'PowerShell только на Windows' }, async () => {
  for (const timeout of [5000, 350]) {
    const t = terminal({ emit, ask: () => true, timeout })
    const pending = t.request({ command: 'Start-Sleep -Seconds 30', cwd })
    if (timeout === 5000) setTimeout(() => t.stop(), 350)
    assert.match(
      (await pending).summary,
      timeout === 5000 ? /пользователем/ : /тайм-ауту/,
    )
    assert.equal(t.busy, false)
  }
})
test('PowerShell: executes exactly the approved multi-line script and returns its output once', { skip: process.platform !== 'win32' && 'PowerShell только на Windows' }, async () => {
  const script =
    '$part = "Проверка"\n[pscustomobject]@{name=$part; value=(20+22)} | ConvertTo-Json -Compress'
  const approvals = []
  const term = terminal({
    emit,
    ask: (data) => {
      approvals.push(data.command)
      return true
    },
  })
  const data = await term.request({ ...opts, command: script })
  assert.deepEqual(approvals, [script])
  assert.deepEqual(JSON.parse(data.share), { name: 'Проверка', value: 42 })
})

const posix = {
  skip: process.platform === 'win32' && 'bash/zsh только на macOS и Linux',
}
test('bash/zsh: UTF-8 output, stderr, cwd and exit codes', posix, async () => {
  const call = (s) => run(s, cwd, new AbortController().signal, emit)
  const data = await call("echo 'Привет'; cd ..")
  assert.equal(data.output.trim(), 'Привет')
  assert.equal(data.directory, fs.realpathSync(path.dirname(cwd)))
  assert.equal(data.code, 0)
  assert.equal((await call('exit 9')).code, 9)
  // У GNU ls код 2, у BSD ls 1, поэтому берём test -e.
  assert.equal((await call('test -e missingfile_498034')).code, 1)
  assert.match((await call('echo ошибка >&2; false')).output, /ошибка/)
})
test('bash/zsh: cancel real process and timeout', posix, async () => {
  for (const timeout of [5000, 350]) {
    const t = terminal({ emit, ask: () => true, timeout })
    const pending = t.request({ command: 'sleep 30', cwd })
    if (timeout === 5000) setTimeout(() => t.stop(), 350)
    assert.match(
      (await pending).summary,
      timeout === 5000 ? /пользователем/ : /тайм-ауту/,
    )
    assert.equal(t.busy, false)
  }
})
test('bash/zsh: executes exactly the approved multi-line script once', posix, async () => {
  const script = 'part="Проверка"\necho "$part $((20+22))"'
  const approvals = []
  const term = terminal({
    emit,
    ask: (data) => {
      approvals.push(data.command)
      return true
    },
  })
  const data = await term.request({ ...opts, command: script })
  assert.deepEqual(approvals, [script])
  assert.equal(data.share.trim(), 'Проверка 42')
})

for (const action of ['stop', 'timeout']) {
  test('bash/zsh: ' + action + ' kills descendants after the shell leader exits', posix, async () => {
    let stopTimer
    const started = Date.now()
    const term = terminal({
      ask: () => true,
      timeout: action === 'timeout' ? 350 : 5000,
      emit(event) {
        if (action === 'stop' && event.kind === 'text' && event.text.includes('child-ready'))
          stopTimer = setTimeout(() => term.stop(), 150)
      },
    })
    try {
      const result = await term.request({ command: 'sleep 2 & echo child-ready; exit 0', cwd })
      assert.match(result.summary, action === 'stop' ? /пользователем/ : /тайм-ауту/)
      assert.ok(Date.now() - started < 1500, 'must stop inherited pipes before the bounded child sleep finishes')
      assert.equal(term.busy, false)
    } finally {
      clearTimeout(stopTimer)
      term.stop()
    }
  })
}

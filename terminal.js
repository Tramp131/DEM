'use strict'
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const windows = process.platform === 'win32'
const systemDir = windows
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  : ''
// Windows: PowerShell 5.1. macOS: zsh. Linux and others: bash, else sh.
const mac = process.platform === 'darwin'
const shell = windows
  ? path.join(systemDir, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : mac
    ? '/bin/zsh'
    : fs.existsSync('/bin/bash')
      ? '/bin/bash'
      : '/bin/sh'
const shellName = windows ? 'PowerShell' : path.basename(shell)
const shellDescription = windows
  ? 'Windows PowerShell 5.1'
  : shellName + (mac ? ' on macOS' : ' on Linux')
const tool = {
  type: 'function',
  function: {
    name: 'run_command',
    description:
      'Propose a readable ' + shellDescription + ' script for the user’s task on this computer, LAN or a specified web service. No project needed. The user must approve each script. DEM automatically returns its exit status and output, including errors. Continue using the result. Never request secrets or retry after refusal.',
    parameters: {
      type: 'object',
      properties: {
        purpose: {
          type: 'string',
          description:
            'One short line in the user’s language. Explain what you will do and name the target, if applicable. Up to 240 characters.',
        },
        command: {
          type: 'string',
          description:
            'Exact script, including line breaks, no Markdown or interactive input, max 4096 characters',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
}

// No user text is interpolated into this wrapper. Pass it as Unicode data,
// then parse exactly the text the user approved. Keep profiles disabled.
const script = String.raw`
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$demSource = $env:DEM_INPUT
$demMarker = $env:DEM_END
$demFolder = $env:DEM_DIR
Remove-Item Env:DEM_INPUT,Env:DEM_END,Env:DEM_DIR
$demExit = 0
try {
  Set-Location -LiteralPath $demFolder -ErrorAction Stop
  $ErrorActionPreference = 'Stop'
  $global:LASTEXITCODE = 0
  . ([ScriptBlock]::Create($demSource))
  $demOk = $?
  if ($LASTEXITCODE -ne 0) { $demExit = $LASTEXITCODE }
  elseif (-not $demOk) { $demExit = 1 }
} catch {
  [Console]::Error.WriteLine($_.ToString())
  $demExit = 1
} finally {
  if ($PWD.Provider.Name -eq 'FileSystem') {
    [Console]::Error.WriteLine($demMarker + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($PWD.ProviderPath)))
  }
}
exit $demExit
`

// Same contract as the PowerShell wrapper: user text is passed only as data
// in the environment and evaluated once. The final directory is reported on
// stderr as base64 behind a unique marker. No profile or rc file is read.
const posixScript = String.raw`
dem_src=$DEM_INPUT
dem_mark=$DEM_END
dem_dir=$DEM_DIR
unset DEM_INPUT DEM_END DEM_DIR
cd "$dem_dir" || exit 1
trap 'dem_code=$?; printf "%s%s\n" "$dem_mark" "$(printf %s "$(pwd -P)" | base64 | tr -d "\n")" >&2; exit $dem_code' EXIT
eval "$dem_src"
`

function shellArgs() {
  if (windows)
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]
  return shellName === 'zsh'
    ? ['-f', '-c', posixScript]
    : shellName === 'bash'
      ? ['--noprofile', '--norc', '-c', posixScript]
      : ['-c', posixScript]
}

function environment(command, marker, cwd) {
  const env = {
    DEM_INPUT: command,
    DEM_END: marker,
    DEM_DIR: cwd,
    POWERSHELL_TELEMETRY_OPTOUT: '1',
    NO_COLOR: '1',
    ...(windows ? {} : { LC_ALL: mac ? 'en_US.UTF-8' : 'C.UTF-8' }),
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|homedrive|homepath|appdata|localappdata|programdata|programfiles(\(x86\))?|programw6432|username|computername|os|processor_architecture|lang|lc_all|java_home|pythonutf8|user|logname|shell|tmpdir|term|xdg_runtime_dir|xdg_config_home|xdg_data_home|xdg_cache_home)$/i.test(
        name,
      )
    )
      env[name] = value
  }
  return env
}
function terminate(child) {
  if (!child.pid) return
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return
    const killer = spawn(
      path.join(systemDir, 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore' },
    )
    const fallback = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    killer.once('error', fallback)
    killer.once('exit', (code) => {
      if (code) fallback()
    })
  } else {
    // The shell can exit before its descendants close inherited pipes. Until
    // close, the process group still needs cancellation even without its leader.
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  }
}
function run(command, cwd, signal, onText) {
  signal.throwIfAborted()
  const marker = 'DEM-' + randomUUID() + ':'
  const child = spawn(
    shell,
    shellArgs(),
    {
      cwd,
      env: environment(command, marker, cwd),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !windows,
      shell: false,
    },
  )
  return new Promise((resolve, reject) => {
    let output = '',
      tail = '',
      shown = 0,
      rest = '',
      directory = cwd,
      truncated = false
    function append(text) {
      if (!text) return
      const available = 262144 - shown
      if (!truncated) {
        const visible = text.length > available
          ? text.slice(0, available) + '\n[Вывод ограничен 256 К символов]\n'
          : text
        truncated = text.length > available
        shown += Math.min(text.length, available)
        output += text.slice(0, available)
        onText(visible)
        text = text.slice(available)
      }
      // Сверх предела терминал молчит, но модель получит конец вывода.
      if (truncated) tail = (tail + text).slice(-32768)
    }
    function errLine(line) {
      const index = line.indexOf(marker)
      if (index < 0) return append(line)
      append(line.slice(0, index))
      const next = Buffer.from(
        line.slice(index + marker.length).trim(),
        'base64',
      ).toString('utf8')
      if (path.isAbsolute(next)) directory = next
    }
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', (s) => {
      rest += s
      const lines = rest.split('\n')
      rest = lines.pop()
      for (const line of lines) errLine(line + '\n')
      if (rest.length > 65536) {
        append(rest)
        rest = ''
      }
    })
    const cancel = () => terminate(child)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', (err) => {
      signal.removeEventListener('abort', cancel)
      reject(
        Error(
          'Не удалось запустить ' +
            shellName +
            '. Проверьте программу и папку. ' +
            (err.code || ''),
        ),
      )
    })
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      errLine(rest)
      resolve({
        code,
        output: tail ? output + '\n[Часть вывода пропущена]\n' + tail : output,
        directory,
      })
    })
  })
}

const outputLimit = 16000
// Best effort only. Only the tool result is filtered. The local terminal
// displays the original process output, including diagnostics.
function forModel(text) {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(text))
    return '[Вывод скрыт. Обнаружен закрытый ключ.]'
  const filtered = text
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [скрыто]')
    .replace(
      /((?:^|[^a-z0-9])(?:authorization|(?:set-)?cookie|password|passwd|(?:api|private)[_-]?key|(?:access[_-]?|refresh[_-]?)?token|client[_-]?secret)["']?\s*[:=]\s*)[^\r\n]+/gi,
      '$1[скрыто]',
    )
    .replace(/\b(?:sk-[\w-]{16,}|(?:[ty][01]_|AQAD-)[\w.-]{12,})/g, '[скрыто]')
  return headAndTail(filtered, outputLimit)
}
// Ошибки обычно в конце лога, поэтому хвосту достаётся три четверти места.
function headAndTail(text, limit) {
  if (text.length <= limit) return text
  const mark = '\n[Вывод сокращён: середина пропущена]\n'
  const head = Math.floor((limit - mark.length) / 4)
  const tail = limit - mark.length - head
  return (
    text.slice(0, head).replace(/[\ud800-\udbff]$/, '') +
    mark +
    text.slice(-tail).replace(/^[\udc00-\udfff]/, '')
  )
}

function terminal({ ask, emit, execute = run, timeout = 600000 }) {
  let active
  return {
    get busy() {
      return !!active
    },
    stop() {
      active?.abort()
    },
    async request({
      command,
      cwd,
      server = '',
      signal,
      purpose = '',
      source = 'Модель',
    }) {
      if (active) throw Error('Терминал занят')
      if (
        typeof command !== 'string' ||
        !command.trim() ||
        command.length > 4096 ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\u2028\u2029]/u.test(
          command.replaceAll('\r\n', '\n'),
        )
      )
        throw Error(
          'Нужна команда до 4096 символов без скрытых управляющих знаков',
        )
      if (
        typeof purpose !== 'string' ||
        purpose.length > 240 ||
        /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(purpose)
      )
        throw Error('Укажите цель скрипта одной строкой до 240 символов')
      const dir = fs.realpathSync(cwd)
      if (!fs.statSync(dir).isDirectory())
        throw Error('Рабочая папка недоступна')
      signal?.throwIfAborted()
      const ctl = (active = new AbortController())
      const abort = () => ctl.abort()
      signal?.addEventListener('abort', abort, { once: true })
      let timer,
        timedOut = false,
        started = false
      try {
        const details = Object.freeze({
          command,
          cwd: dir,
          server,
          purpose,
          source,
          outputLimit,
        })
        const accepted = await ask(details, ctl.signal)
        if (accepted !== true || ctl.signal.aborted) {
          emit({ kind: 'denied', command, cwd: dir })
          return {
            summary: 'Пользователь отклонил команду.',
            declined: true,
          }
        }
        if (fs.realpathSync(dir) !== dir)
          throw Error('Рабочая папка изменилась')
        started = true
        emit({ kind: 'start', command, cwd: dir, server, source })
        timer = setTimeout(() => {
          timedOut = true
          ctl.abort()
        }, timeout)
        const result = await execute(command, dir, ctl.signal, (text) =>
          emit({ kind: 'text', text }),
        )
        clearTimeout(timer)
        const summary = timedOut
          ? 'Остановлено по тайм-ауту'
          : ctl.signal.aborted
            ? 'Остановлено пользователем'
            : result.code === null
              ? 'Процесс прерван'
              : 'Код выхода: ' + result.code
        // The modal explicitly covers both actions for this single script.
        // Manual commands have no recipient. Aborting discards partial results.
        const share =
          server && !ctl.signal.aborted && result.output
            ? forModel(result.output)
            : ''
        const note = share ? ' · Вывод для модели подготовлен' : ''
        emit({
          kind: 'end',
          summary: summary + note,
          code: result.code,
          stopped: ctl.signal.aborted,
        })
        return {
          summary,
          share,
          declined: ctl.signal.aborted,
          directory: !server && !ctl.signal.aborted ? result.directory : dir,
        }
      } catch (err) {
        if (started) emit({ kind: 'end', summary: err.message, code: -1 })
        throw err
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        active = null
      }
    },
  }
}
module.exports = { terminal, tool, run, shellName, windows, headAndTail }

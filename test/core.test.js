const test = require('node:test'),
  assert = require('node:assert/strict')
const http = require('node:http'),
  fs = require('node:fs'),
  path = require('node:path')
const api = require('../provider'),
  ws = require('../workspace')
async function fixture(t, fn) {
  const server = http.createServer(fn)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return 'http://127.0.0.1:' + server.address().port
}
test('URLs', () => {
  assert.equal(
    api.normalize('ollama', 'http://192.168.1.51:11434/api/'),
    'http://192.168.1.51:11434',
  )
  assert.equal(
    api.normalize('openai', 'https://example.com/'),
    'https://example.com/v1',
  )
  for (const s of [
    'file:///a',
    'http://user:pass@localhost',
    'http://host/?key=a',
  ])
    assert.throws(() => api.normalize('ollama', s))
})
test('Ollama list, UTF8 split and tool message', async (t) => {
  const url = await fixture(t, (req, res) => {
    if (req.url === '/api/tags') return res.end('{"models":[{"name":"test"}]}')
    assert.equal(req.url, '/api/chat')
    const buf = Buffer.from('{"message":{"content":"Привет"}}\n')
    res.write(buf.subarray(0, buf.indexOf('П') + 1))
    setTimeout(
      () =>
        res.end(
          Buffer.concat([
            buf.subarray(buf.indexOf('П') + 1),
            Buffer.from(
              '{"done":true,"message":{"tool_calls":[{"function":{"name":"list_files","arguments":{"path":"."}}}]}}',
            ),
          ]),
        ),
      5,
    )
  })
  const p = { url, type: 'ollama', model: 'test' }
  assert.deepEqual(await api.models(p), ['test'])
  const r = await api.chat(p, [], ws.tools, AbortSignal.timeout(2000), () => {})
  assert.equal(r.content, 'Привет')
  assert.equal(r.tool_calls[0].function.name, 'list_files')
})
test('OpenAI-compatible models, SSE and function call fragments', async (t) => {
  const url = await fixture(t, (req, res) => {
    if (req.url === '/v1/models') return res.end('{"data":[{"id":"test"}]}')
    assert.equal(req.url, '/v1/chat/completions')
    for (const delta of [
      { content: 'OK' },
      {
        tool_calls: [
          {
            index: 0,
            id: 'a',
            function: { name: 'read_file', arguments: '{"path":' },
          },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: '"foo"}' } }] },
    ])
      res.write(
        'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\r\n\r\n',
      )
    res.end('data: [DONE]\n\n')
  })
  const p = { url, type: 'openai', model: 'test' }
  assert.deepEqual(await api.models(p), ['test'])
  const r = await api.chat(p, [], ws.tools, AbortSignal.timeout(2000), () => {})
  assert.equal(r.content, 'OK')
  assert.equal(JSON.parse(r.tool_calls[0].function.arguments).path, 'foo')
})
test('no redirects and no silent truncation', async (t) => {
  const url = await fixture(t, (req, res) => {
    if (req.url === '/api/tags') res.writeHead(302, { Location: '/other' })
    res.end('{"message":{"content":"half"}}\n')
  })
  const p = { url, type: 'ollama' }
  await assert.rejects(api.models(p), /Нет соединения/)
  await assert.rejects(
    api.chat(p, [], [], AbortSignal.timeout(2000), () => {}),
    /прервано/,
  )
})
test('project boundaries, review, stale read, backup', async (t) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'dem-test-')),
  )
  const link = path.join(root, 'link')
  t.after(() => {
    // Drop the junction before walking the tree, including on Windows.
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink())
      fs.unlinkSync(link)
    fs.rmSync(root, { recursive: true, maxRetries: 3 })
  })
  const seen = new Map()
  const run = (name, approve = () => false) =>
    ws.execute(
      root,
      { function: { name, arguments: { path: 'one.txt', content: 'new' } } },
      seen,
      approve,
    )
  for (const rel of [
    '../foo',
    'C:\\foo',
    'x:y',
    'COM1',
    '.env',
    '/etc/passwd',
    '..\\a',
    'foo.exe',
  ])
    assert.throws(() => ws.resolve(root, rel, true))
  const target = path.join(root, 'target-folder')
  fs.mkdirSync(target)
  fs.symlinkSync(target, link, 'junction')
  assert.throws(() => ws.resolve(root, 'link/one.txt', true))
  const f = path.join(root, 'one.txt')
  await run('write_file')
  assert.equal(fs.existsSync(f), false)
  fs.writeFileSync(f, 'old')
  await assert.rejects(run('write_file', () => true))
  assert.equal(await run('read_file'), 'old')
  await assert.rejects(
    run('write_file', () => {
      fs.writeFileSync(f, 'external')
      return true
    }),
  )
  assert.equal(await run('read_file'), 'external')
  await run('write_file', () => true)
  assert.equal(ws.read(f), 'new')
  assert.equal(
    ws.read(
      path.join(
        root,
        fs.readdirSync(root).find((x) => x.endsWith('.bak')),
      ),
    ),
    'external',
  )
})

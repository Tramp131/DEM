'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const api = require('../provider')

const tools = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a project file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
]

function claudeEvents(events) {
  const body = Buffer.from(
    events
      .map(
        (event) =>
          'event: ' +
          event.type +
          '\r\ndata: ' +
          JSON.stringify(event) +
          '\r\n\r\n',
      )
      .join(''),
  )
  return new Response(
    new ReadableStream({
      start(controller) {
        const split = body.indexOf('И') + 1
        controller.enqueue(body.subarray(0, split))
        controller.enqueue(body.subarray(split))
        controller.close()
      },
    }),
  )
}

function openAIEvents(deltas, finishReason = 'stop') {
  const events = deltas.map((delta) => ({ choices: [{ delta }] }))
  events.push({ choices: [{ delta: {}, finish_reason: finishReason }] })
  return new Response(
    events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('') +
      'data: [DONE]\n\n',
  )
}

const claude = {
  type: 'anthropic',
  url: 'https://api.anthropic.com/v1',
  model: 'test-claude',
  key: 'test-key',
}

test('Ollama returns truncation status and keeps it out of subsequent requests', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://localhost:11434/api/chat')
    requests.push(JSON.parse(options.body))
    return new Response(
      JSON.stringify({ message: { content: 'Часть ответа' }, done: false }) +
        '\n' +
        JSON.stringify({
          message: { content: '' },
          done: true,
          done_reason: requests.length === 1 ? 'length' : 'stop',
        }) +
        '\n',
    )
  })
  const provider = { type: 'ollama', url: 'http://localhost:11434', model: 'test' }
  const messages = [{ role: 'user', content: 'Test' }]
  const emitted = []
  const signal = new AbortController().signal
  const reply = await api.chat(provider, messages, [], signal, (event) =>
    emitted.push(event),
  )
  assert.equal(reply.truncated, true)
  assert.deepEqual(JSON.parse(JSON.stringify(reply)), {
    role: 'assistant', content: 'Часть ответа',
  })
  assert.deepEqual(emitted, [
    { text: 'Часть ответа' },
    { text: '\n\n*Ответ ограничен моделью по длине.*' },
  ])
  messages.push(reply, { role: 'user', content: 'Continue' })
  const normal = await api.chat(provider, messages, [], signal, () => {})
  assert.deepEqual(normal, { role: 'assistant', content: 'Часть ответа' })
  assert.equal(Object.hasOwn(normal, 'truncated'), false)
  assert.deepEqual(requests[1].messages[1], {
    role: 'assistant', content: 'Часть ответа',
  })
  assert.equal(reply.truncated, true)
})

test('Claude normalizes API paths and lists all models', async (t) => {
  assert.equal(
    api.normalize('anthropic', 'https://api.anthropic.com'),
    claude.url,
  )
  assert.equal(
    api.normalize('anthropic', claude.url + '/messages/'),
    claude.url,
  )
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers['x-api-key'], claude.key)
    assert.equal(options.headers['anthropic-version'], '2023-06-01')
    assert.equal(options.headers.Authorization, undefined)
    assert.equal(options.redirect, 'error')
    assert.equal(options.method, 'GET')
    if (url === claude.url + '/models')
      return Response.json({
        data: [{ id: 'm2' }],
        has_more: true,
        last_id: 'p/2',
      })
    assert.equal(url, claude.url + '/models?after_id=p%2F2')
    return Response.json({
      data: [{ id: 'm1' }, { id: 'm2' }],
      has_more: false,
    })
  })
  assert.deepEqual(await api.models(claude), ['m1', 'm2'])
  assert.equal(fetch.mock.callCount(), 2)
})

test('Claude streams text and parallel tools and receives their results together', async (t) => {
  const start = (index, content_block) => ({
    type: 'content_block_start',
    index,
    content_block,
  })
  const delta = (index, delta) => ({
    type: 'content_block_delta',
    index,
    delta,
  })
  const stop = (index) => ({ type: 'content_block_stop', index })
  const finish = (stop_reason) => [
    { type: 'message_delta', delta: { stop_reason } },
    { type: 'message_stop' },
  ]
  const context = [
    { role: 'system', content: 'System instructions' },
    { role: 'user', content: 'Read the files' },
  ]
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, claude.url + '/messages')
    requests.push(JSON.parse(options.body))
    if (requests.length === 1)
      return claudeEvents([
        { type: 'message_start' },
        start(0, { type: 'thinking', thinking: '', signature: '' }),
        delta(0, { type: 'thinking_delta', thinking: 'Internal text' }),
        delta(0, { type: 'signature_delta', signature: 'opaque-signature' }),
        stop(0),
        { type: 'ping' },
        start(1, { type: 'text', text: '' }),
        delta(1, { type: 'text_delta', text: 'Ищу файлы.' }),
        stop(1),
        start(2, {
          type: 'tool_use',
          id: 'call-a',
          name: 'read_file',
          input: {},
        }),
        delta(2, { type: 'input_json_delta', partial_json: '{"path":' }),
        delta(2, { type: 'input_json_delta', partial_json: '"a.txt"}' }),
        stop(2),
        start(3, {
          type: 'tool_use',
          id: 'call-b',
          name: 'read_file',
          input: {},
        }),
        delta(3, {
          type: 'input_json_delta',
          partial_json: '{"path":"b.txt"}',
        }),
        stop(3),
        ...finish('tool_use'),
      ])
    return claudeEvents([
      start(0, { type: 'text', text: 'Файлы ' }),
      delta(0, { type: 'text_delta', text: 'прочитаны.' }),
      stop(0),
      ...finish('end_turn'),
    ])
  })
  const published = []
  const signal = AbortSignal.timeout(2000)
  const answer = await api.chat(claude, context, tools, signal, (event) =>
    published.push(event),
  )
  assert.equal(answer.content, 'Ищу файлы.')
  assert.deepEqual(
    answer.tool_calls.map((call) => [
      call.id,
      call.function.name,
      JSON.parse(call.function.arguments),
    ]),
    [
      ['call-a', 'read_file', { path: 'a.txt' }],
      ['call-b', 'read_file', { path: 'b.txt' }],
    ],
  )
  assert.deepEqual(published, [
    { status: 'Модель обдумывает ответ…' },
    { text: 'Ищу файлы.' },
  ])
  context.push(
    answer,
    { role: 'tool', tool_call_id: 'call-a', content: 'A' },
    { role: 'tool', tool_call_id: 'call-b', content: 'B' },
  )
  const final = await api.chat(claude, context, tools, signal, () => {})
  assert.deepEqual(final, { role: 'assistant', content: 'Файлы прочитаны.' })
  assert.equal(requests[0].system, 'System instructions')
  assert.equal(requests[0].stream, true)
  assert.ok(requests[0].max_tokens > 0)
  assert.deepEqual(requests[0].tools, [
    {
      name: 'read_file',
      description: 'Read a project file',
      input_schema: tools[0].function.parameters,
    },
  ])
  assert.deepEqual(requests[1].messages, [
    { role: 'user', content: [{ type: 'text', text: 'Read the files' }] },
    {
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: 'Internal text',
          signature: 'opaque-signature',
        },
        { type: 'text', text: 'Ищу файлы.' },
        {
          type: 'tool_use',
          id: 'call-a',
          name: 'read_file',
          input: { path: 'a.txt' },
        },
        {
          type: 'tool_use',
          id: 'call-b',
          name: 'read_file',
          input: { path: 'b.txt' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call-a', content: 'A' },
        { type: 'tool_result', tool_use_id: 'call-b', content: 'B' },
      ],
    },
  ])
})

test('Claude surfaces stream errors and detects a missing message_stop', async (t) => {
  let events = [{ type: 'error', error: { type: 'overloaded_error' } }]
  t.mock.method(globalThis, 'fetch', async () => claudeEvents(events))
  const signal = AbortSignal.timeout(2000)
  const chat = () =>
    api.chat(claude, [{ role: 'user', content: 'Test' }], [], signal, () => {})
  await assert.rejects(chat, /перегружен/)
  events = [{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }]
  await assert.rejects(chat, /прервано до конца ответа/)
})

test('compatible APIs replay the metadata required after tool calls', async (t) => {
  const providers = [
    {
      url: 'https://generativelanguage.googleapis.com/v1beta/openai',
      toolMetadata: {
        extra_content: { google: { thought_signature: 'opaque-signature' } },
      },
    },
    {
      url: 'https://api.z.ai/api/paas/v4',
      reasoning: [
        { reasoning_content: 'Step 1. ' },
        { reasoning_content: 'Step 2.' },
      ],
      metadata: { reasoning_content: 'Step 1. Step 2.' },
    },
    {
      url: 'https://api.deepseek.com/v1',
      reasoning: [{ reasoning_content: 'Use the tool.' }],
      metadata: { reasoning_content: 'Use the tool.' },
    },
    {
      url: 'https://openrouter.ai/api/v1',
      reasoning: [
        {
          reasoning_details: [
            { type: 'reasoning.text', index: 0, text: 'Step 1.' },
          ],
        },
        {
          reasoning_details: [
            { type: 'reasoning.encrypted', index: 1, data: 'opaque-data' },
          ],
        },
      ],
      metadata: {
        reasoning_details: [
          { type: 'reasoning.text', index: 0, text: 'Step 1.' },
          { type: 'reasoning.encrypted', index: 1, data: 'opaque-data' },
        ],
      },
    },
  ]
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const config = providers.find(
      (provider) => url === provider.url + '/chat/completions',
    )
    assert.ok(config)
    assert.equal(options.headers.Authorization, 'Bearer test-key')
    const { messages, thinking } = JSON.parse(options.body)
    assert.equal(thinking, undefined)
    const calls = [
      {
        id: 'call-1',
        index: 0,
        function: { name: 'read_file', arguments: '{"path":' },
      },
      { index: 0, function: { arguments: '"a.txt"}' }, ...config.toolMetadata },
    ]
    if (messages.length === 1)
      return openAIEvents(
        [
          ...(config.reasoning || []),
          ...calls.map((call) => ({ tool_calls: [call] })),
        ],
        'tool_calls',
      )
    assert.deepEqual(messages[1], {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          type: 'function',
          id: 'call-1',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
          ...config.toolMetadata,
        },
      ],
      ...config.metadata,
    })
    return openAIEvents([{ content: 'Done' }])
  })
  for (const { url } of providers) {
    const p = { type: 'openai', url, model: 'test-model', key: 'test-key' }
    const signal = AbortSignal.timeout(2000)
    const messages = [{ role: 'user', content: 'Test' }]
    const answer = await api.chat(p, messages, tools, signal, () => {})
    messages.push(answer, {
      role: 'tool',
      tool_call_id: 'call-1',
      content: 'Result',
    })
    assert.equal(
      (await api.chat(p, messages, tools, signal, () => {})).content,
      'Done',
    )
  }
})

test('DeepSeek accepts historical text turns in project mode', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body))
    return openAIEvents([{ content: 'Done' }])
  })
  const p = {
    type: 'openai',
    url: 'https://api.deepseek.com/v1',
    model: 'test-model',
  }
  const messages = [
    { role: 'user', content: 'First question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: 'Second question' },
  ]
  const signal = AbortSignal.timeout(2000)
  await api.chat(p, messages, tools, signal, () => {})
  await api.chat(p, messages, [], signal, () => {})
  assert.deepEqual(requests[0].thinking, { type: 'disabled' })
  assert.equal(requests[1].thinking, undefined)
})


test('Chat Completions displays refusal without dispatching mixed tool calls', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => openAIEvents([
    { tool_calls: [{ index: 0, id: 'call', function: { name: 'run_command', arguments: '{}' } }] },
    { refusal: 'Не ' }, { refusal: 'могу.' },
  ], 'tool_calls'))
  const emitted = []
  const reply = await api.chat({ type: 'openai', url: 'https://example.test/v1', model: 'test' }, [], tools, new AbortController().signal, (e) => emitted.push(e))
  assert.equal(reply.content, 'Не могу.')
  assert.equal(reply.tool_calls, undefined)
  assert.equal(reply.refusal, true)
  assert.equal(emitted.map((e) => e.text || '').join(''), 'Не могу.')
})

const alice = {
  type: 'openai',
  preset: 'alice',
  url: 'https://ai.api.cloud.yandex.net/v1',
  folderId: 'b1g-test-folder',
  model: 'gpt://b1g-test-folder/aliceai-llm-flash',
  key: 'fixture-api-key',
}

test('Alice sends chat completions with API-key and catalog headers and streams text', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options })
    return openAIEvents([{ content: 'При' }, { content: 'вет' }])
  })
  const emitted = []
  const signal = new AbortController().signal
  const messages = [{ role: 'user', content: 'Test' }]
  const reply = await api.chat(alice, messages, [], signal, (event) => emitted.push(event))
  assert.deepEqual(reply, { role: 'assistant', content: 'Привет' })
  assert.deepEqual(emitted, [{ text: 'При' }, { text: 'вет' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://ai.api.cloud.yandex.net/v1/chat/completions')
  assert.equal(calls[0].redirect, 'error')
  assert.equal(calls[0].signal, signal)
  assert.equal(calls[0].method, 'POST')
  assert.deepEqual(calls[0].headers, {
    Authorization: 'Api-Key fixture-api-key',
    'OpenAI-Project': 'b1g-test-folder',
    'Content-Type': 'application/json',
  })
  assert.deepEqual(JSON.parse(calls[0].body), { model: alice.model, messages, stream: true })
})

test('Alice Pro accepts ordinary chat without tools and its reasoning is private', async (t) => {
  const pro = { ...alice, model: 'gpt://b1g-test-folder/aliceai-llm' }
  const messages = [{ role: 'system', content: 'System' }, { role: 'user', content: 'Question' }]
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options })
    return openAIEvents([{ reasoning_content: 'Internal' }, { content: 'Ответ.' }])
  })
  const emitted = []
  const reply = await api.chat(pro, messages, [], AbortSignal.timeout(2000), (event) => emitted.push(event))
  assert.deepEqual(reply, { role: 'assistant', content: 'Ответ.' })
  assert.deepEqual(emitted, [{ status: 'Модель обдумывает ответ…' }, { text: 'Ответ.' }])
  assert.equal(requests[0].url, pro.url + '/chat/completions')
  assert.deepEqual(JSON.parse(requests[0].body), { model: pro.model, messages, stream: true })
})

test('Alice Pro parses a streamed tool request and keeps it paired with the result', async (t) => {
  const pro = { ...alice, model: 'gpt://b1g-test-folder/aliceai-llm' }
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(JSON.parse(options.body))
    if (requests.length === 1) return openAIEvents([
      { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
    ], 'tool_calls')
    return openAIEvents([{ content: 'Read complete.' }])
  })
  const messages = [{ role: 'user', content: 'Read project file' }]
  const signal = AbortSignal.timeout(2000)
  const answer = await api.chat(pro, messages, tools, signal, () => {})
  assert.deepEqual(answer.tool_calls, [{ type: 'function', id: 'call-1', function: {
    name: 'read_file', arguments: '{"path":"a.txt"}',
  } }])
  const result = { role: 'tool', tool_call_id: 'call-1', content: 'Example' }
  messages.push(answer, result)
  assert.equal((await api.chat(pro, messages, [], signal, () => {})).content, 'Read complete.')
  assert.deepEqual(requests[0].tools, tools)
  assert.deepEqual(requests[1].messages, messages)
  assert.equal(requests[1].tools, undefined)
})

test('Alice Pro identifies explicit rejection of the tools parameter without misclassifying text errors', async (t) => {
  const pro = { ...alice, model: 'gpt://b1g-test-folder/aliceai-llm' }
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { message: "Unsupported parameter: 'tools'" },
  }, { status: 400 }))
  const chat = (available) => api.chat(pro, [{ role: 'user', content: 'Test' }], available,
    AbortSignal.timeout(2000), () => {})
  await assert.rejects(chat(tools), (error) => error.toolsUnsupported === true)
  await assert.rejects(chat([]), (error) => error.status === 400 && !error.toolsUnsupported)
})

test('Alice refuses to send credentials or chat messages with an altered route or model', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => openAIEvents([{ content: 'Oops' }]))
  for (const changed of [
    { url: 'https://other.example/v1' },
    { url: 'https://ai.api.cloud.yandex.net/v1/other' },
    { type: 'anthropic' },
    { folderId: 'other-folder' },
    { folderId: 'bad\r\nvalue' },
    { model: 'gpt://other-folder/aliceai-llm' },
    { model: 'gpt://b1g-test-folder/another-model' },
    { key: '' },
  ]) {
    await assert.rejects(api.chat({ ...alice, ...changed }, [], [], new AbortController().signal, () => {}),
      /Алис|каталог|модел|ключ/i)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('Alice reports authentication, permissions, quotas and upstream errors without revealing the key', async (t) => {
  let status, payload
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload, { status }))
  const chat = () => api.chat(alice, [], tools, new AbortController().signal, () => {})
  const errors = [
    [401, { message: 'Unknown api key ' + alice.key }, /401.*ключ/i],
    [403, { message: 'No permission to use model ' + alice.key }, /403.*каталог.*прав/i],
    [429, { error: { message: 'Rate exhausted ' + alice.key } }, /429.*(квот|лимит)/i],
    [400, { message: 'Invalid model URI with ' + alice.key }, /400.*Invalid model URI.*•••/i],
    [503, { message: 'Unavailable ' + alice.key }, /503.*недоступ/i],
  ]
  for (const [code, body, expected] of errors) {
    status = code
    payload = body
    await assert.rejects(chat, (error) => {
      assert.match(error.message, expected)
      assert.equal(error.status, status)
      assert.equal(error.message.includes(alice.key), false)
      return true
    })
  }
  status = 400
  payload = { message: 'This model does not support tools' }
  await assert.rejects(chat, (error) => error.toolsUnsupported === true)
})

test('Alice does not disclose the key in an interrupted response stream', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.error(Error('Interrupted ' + alice.key))
    },
  })))
  await assert.rejects(api.chat(alice, [], [], new AbortController().signal, () => {}), (error) => {
    assert.match(error.message, /прерван/i)
    assert.equal(error.message.includes(alice.key), false)
    return true
  })
})

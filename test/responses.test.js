'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const api = require('../responses')

function response(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

test('models uses the fixed endpoint and filters visibility without reordering', async (t) => {
  const original = global.fetch
  t.after(() => {
    global.fetch = original
  })
  let seen
  global.fetch = async (url, options) => {
    seen = { url, options }
    return new Response(
      JSON.stringify({
        models: [
          { slug: 'm2', display_name: 'Model Two', visibility: 'list' },
          { slug: 'hidden', display_name: 'Hidden', visibility: 'hide' },
          { slug: 'm1', display_name: 'Model One', visibility: 'list' },
        ],
      }),
    )
  }
  assert.deepEqual(await api.models({ key: 'dummy-test-token' }), [
    { id: 'm2', name: 'Model Two' },
    { id: 'm1', name: 'Model One' },
  ])
  assert.equal(seen.url, 'https://api.openai.com/v1/models')
  assert.equal(seen.options.headers.Authorization, 'Bearer dummy-test-token')
  assert.equal(seen.options.redirect, 'error')
})

test('chat streams text, function calls and maps tool output; fixed secure request', async (t) => {
  const original = global.fetch
  t.after(() => {
    global.fetch = original
  })
  let seen
  global.fetch = async (url, options) => {
    seen = { url, options }
    const events = [
      { type: 'response.output_text.delta', delta: 'Hi' },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: {
          type: 'function_call',
          call_id: 'fc1',
          name: 'read_file',
          arguments: '',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        output_index: 1,
        delta: '{"path":"a.txt"}',
      },
      { type: 'response.completed' },
    ]
      .map((e) => 'data: ' + JSON.stringify(e) + '\n\n')
      .join('')
    return response(events)
  }
  const emitted = []
  const tool = {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read',
      parameters: { type: 'object' },
    },
  }
  const reply = await api.chat(
    { key: 'dummy-test-token', model: 'gpt-test' },
    [
      { role: 'user', content: 'hello' },
      { role: 'tool', tool_call_id: 'prior', content: 'file text' },
    ],
    [tool],
    AbortSignal.timeout(2000),
    (event) => emitted.push(event),
  )
  assert.equal(reply.content, 'Hi')
  assert.equal(reply.tool_calls[0].id, 'fc1')
  assert.deepEqual(JSON.parse(reply.tool_calls[0].function.arguments), {
    path: 'a.txt',
  })
  assert.deepEqual(emitted, [{ text: 'Hi' }])
  assert.equal(seen.url, 'https://api.openai.com/v1/responses')
  assert.equal(seen.options.redirect, 'error')
  const body = JSON.parse(seen.options.body)
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  assert.equal(body.tools[0].name, 'read_file')
  assert.equal(body.input[1].type, 'function_call_output')
})

test('redirect errors and API errors never disclose bearer token', async (t) => {
  const original = global.fetch
  t.after(() => {
    global.fetch = original
  })
  global.fetch = async () => {
    throw new TypeError('redirect blocked')
  }
  await assert.rejects(api.models({ key: 'secret-dummy' }), /перенаправил/)
  global.fetch = async () => new Response('secret-dummy', { status: 401 })
  await assert.rejects(api.models({ key: 'secret-dummy' }), (e) => {
    assert.match(e.message, /Войдите снова/)
    assert.doesNotMatch(e.message, /secret-dummy/)
    assert.equal(e.expired, true)
    assert.equal(e.status, 401)
    return true
  })
})

test('HTTP errors provide safe status, code and recovery hints only', async (t) => {
  const original = global.fetch
  t.after(() => {
    global.fetch = original
  })
  const cases = [
    [
      401,
      {
        error: {
          code: 'subscription_sharing_invalid_user',
          message: 'PII secret-dummy',
        },
      },
      /Войдите снова/,
      true,
    ],
    [
      403,
      { detail: 'private account detail' },
      /политикой или регионом/,
      false,
    ],
    [
      403,
      {
        error: {
          code: 'subscription_sharing_user_not_eligible',
          message: 'private',
        },
      },
      /недоступен для этой учётной записи/,
      false,
    ],
    [
      403,
      { error: { code: 'subscription_sharing_route_not_supported' } },
      /Responses API/,
      false,
    ],
    [
      400,
      {
        error: {
          code: 'subscription_sharing_unsupported_capability',
          param: 'private-param',
        },
      },
      /не поддерживается/,
      false,
    ],
    [
      404,
      { error: { code: 'model_not_found', message: 'private' } },
      /Обновите список моделей/,
      false,
    ],
    [
      429,
      { error: { code: 'subscription_sharing_usage_limit_exceeded' } },
      /Лимит использования/,
      false,
    ],
    [
      503,
      { error: { code: 'subscription_sharing_usage_unavailable' } },
      /Временный отказ/,
      false,
    ],
  ]
  for (const [status, payload, hint, expired] of cases) {
    global.fetch = async () => new Response(JSON.stringify(payload), { status })
    await assert.rejects(api.models({ key: 'secret-dummy' }), (e) => {
      assert.equal(e.status, status)
      assert.equal(e.expired === true, expired)
      assert.match(e.message, hint)
      assert.doesNotMatch(
        e.message,
        /secret-dummy|private|PII|private-param|detail/,
      )
      return true
    })
  }
})

test('streamed response errors map to safe action hints', async (t) => {
  const original = global.fetch
  t.after(() => {
    global.fetch = original
  })
  const cases = [
    ['subscription_sharing_usage_limit_exceeded', /Лимит использования/],
    ['subscription_sharing_usage_unavailable', /Временный отказ/],
    [
      'subscription_sharing_user_not_eligible',
      /недоступен для этой учётной записи/,
    ],
    ['subscription_sharing_unsupported_capability', /не поддерживается/],
    ['chatpass_v2_scope_not_authorized', /Разрешение входа/],
    ['model_not_found', /Обновите список моделей/],
  ]
  for (const [code, hint] of cases) {
    global.fetch = async () =>
      response(
        'data: ' +
          JSON.stringify({
            type: 'response.failed',
            response: { error: { code, message: 'private data secret-dummy' } },
          }) +
          '\n\n',
      )
    await assert.rejects(
      api.chat(
        { key: 'secret-dummy', model: 'test' },
        [],
        [],
        AbortSignal.timeout(1000),
        () => {},
      ),
      (e) => {
        assert.match(e.message, hint)
        assert.doesNotMatch(e.message, /private data|secret-dummy/)
        assert.equal(e.code, code)
        return true
      },
    )
  }
})


function eventsResponse(events) {
  return response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''))
}

test('Responses bounds accumulated tool arguments and final replacements', async (t) => {
  let events
  t.mock.method(globalThis, 'fetch', async () => eventsResponse(events))
  const start = { type: 'response.output_item.added', output_index: 0,
    item: { type: 'function_call', call_id: 'call', name: 'write_file', arguments: '' } }
  const large = 'x'.repeat(1000001)
  for (const tail of [
    [{ type: 'response.function_call_arguments.delta', output_index: 0, delta: large },
     { type: 'response.function_call_arguments.delta', output_index: 0, delta: large }],
    [{ type: 'response.output_item.done', output_index: 0,
       item: { ...start.item, arguments: large + large } }],
    [{ type: 'response.completed', response: { output: [{ ...start.item, arguments: large + large }] } }],
  ]) {
    events = [start, ...tail, { type: 'response.completed' }]
    await assert.rejects(api.chat({ key: 'dummy', model: 'test' }, [], [], new AbortController().signal, () => {}), /ограничение/)
  }
})

test('Responses displays refusal and suppresses mixed function calls', async (t) => {
  let events
  t.mock.method(globalThis, 'fetch', async () => eventsResponse(events))
  const call = { type: 'response.output_item.added', output_index: 0,
    item: { type: 'function_call', call_id: 'call', name: 'run_command', arguments: '{}' } }
  for (const refusals of [
    [{ type: 'response.refusal.delta', delta: 'Не могу.' }, { type: 'response.refusal.done', refusal: 'Не могу.' }],
    [{ type: 'response.refusal.done', refusal: 'Не могу.' }],
    [{ type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'refusal', refusal: 'Не могу.' }] } }],
    [{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Не могу.' }] }] } }],
  ]) {
    events = [call, ...refusals, { type: 'response.completed' }]
    const emitted = []
    const reply = await api.chat({ key: 'dummy', model: 'test' }, [], [], new AbortController().signal, (e) => emitted.push(e))
    assert.equal(reply.content, 'Не могу.')
    assert.equal(reply.tool_calls, undefined)
    assert.equal(reply.refusal, true)
    assert.equal(emitted.map((e) => e.text || '').join(''), 'Не могу.')
  }
})

test('Responses bounds refusal data supplied only by the terminal event', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    { type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'x'.repeat(2000001) }] }] } },
  ]))
  await assert.rejects(api.chat({ key: 'dummy', model: 'test' }, [], [], new AbortController().signal, () => {}), /ограничение/)
})


test('Responses bounds the final arguments event before a completed response', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    { type: 'response.output_item.added', output_index: 0,
      item: { type: 'function_call', call_id: 'call', name: 'write_file', arguments: '' } },
    { type: 'response.output_text.delta', delta: 'x'.repeat(200) },
    { type: 'response.function_call_arguments.done', output_index: 0, arguments: 'x'.repeat(1999900) },
    { type: 'response.completed' },
  ]))
  await assert.rejects(api.chat({ key: 'dummy', model: 'test' }, [], [], new AbortController().signal, () => {}), /ограничение/)
})

for (const phase of ['headers', 'body']) {
  test('model discovery reports a temporary timeout during ' + phase, async (t) => {
    const controller = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => controller.signal)
    const fail = () => {
      controller.abort(new DOMException('catalog timed out', 'TimeoutError'))
      throw controller.signal.reason
    }
    t.mock.method(globalThis, 'fetch', async () => {
      if (phase === 'headers') return fail()
      const response = Response.json({ models: [] })
      t.mock.method(response, 'json', async () => fail())
      return response
    })
    await assert.rejects(api.models({ key: 'dummy' }), (error) => {
      assert.equal(error.temporary, true)
      return true
    })
  })
}

test('model discovery reports a temporary error when the response body disconnects', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('terminated: private data')) },
  })))
  await assert.rejects(api.models({ key: 'dummy' }), (error) => {
    assert.equal(error.temporary, true)
    assert.doesNotMatch(error.message, /private data/)
    return true
  })
})

const runEvents = (emit = () => {}) => api.chat(
  { key: 'dummy', model: 'test' }, [], [], new AbortController().signal, emit,
)
const toolItem = { type: 'function_call', call_id: 'call', name: 'read_file', arguments: '{}' }

test('Responses rejects invalid tool fields and argument fragments with safe format errors', async (t) => {
  let events
  t.mock.method(globalThis, 'fetch', async () => eventsResponse(events))
  const invalid = [null, 1, false, [], { private: 'secret-dummy' }]
  for (const field of ['call_id', 'name', 'arguments']) {
    for (const value of invalid) {
      for (const type of ['response.output_item.added', 'response.output_item.done']) {
        events = [{ type, output_index: 0, item: { ...toolItem, [field]: value } }, { type: 'response.completed' }]
        await assert.rejects(runEvents(), /Ошибка формата потока API OpenAI/)
      }
    }
  }
  for (const value of invalid) {
    for (const type of ['response.function_call_arguments.delta', 'response.function_call_arguments.done']) {
      events = [
        { type: 'response.output_item.added', output_index: 0, item: toolItem },
        { type, output_index: 0, delta: value, arguments: value },
        { type: 'response.completed' },
      ]
      await assert.rejects(runEvents(), /Ошибка формата потока API OpenAI/)
    }
  }
})
test('Responses rejects invalid output and refusal positions before emitting text', async (t) => {
  let events
  t.mock.method(globalThis, 'fetch', async () => eventsResponse(events))
  for (const value of [-1, 0.5, '0', null, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
    for (const field of ['output_index', 'content_index']) {
      events = [{ type: 'response.refusal.delta', delta: 'secret-dummy', [field]: value }, { type: 'response.completed' }]
      const emitted = []
      await assert.rejects(runEvents((event) => emitted.push(event)), /Ошибка формата потока API OpenAI/)
      assert.deepEqual(emitted, [])
    }
    events = [{ type: 'response.output_item.added', output_index: value, item: toolItem }, { type: 'response.completed' }]
    await assert.rejects(runEvents(), /Ошибка формата потока API OpenAI/)
  }
})
test('Responses checks the cumulative limit before emitting an overflowing text delta', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    { type: 'response.output_text.delta', delta: 'x'.repeat(1999900) },
    { type: 'response.output_text.delta', delta: 'y'.repeat(200) },
    { type: 'response.completed' },
  ]))
  const emitted = []
  await assert.rejects(runEvents((event) => emitted.push(event.text)), /ограничение/)
  assert.equal(emitted.join('').length, 1999900)
  assert.doesNotMatch(emitted.join(''), /y/)
})
test('Responses bounds distinct refusal positions even for empty fragments', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    ...Array.from({ length: 13 }, (_, content_index) => ({
      type: 'response.refusal.delta', content_index, delta: content_index ? '' : 'Denied',
    })),
    { type: 'response.completed' },
  ]))
  await assert.rejects(runEvents(), /ограничение/)
})
test('Responses preserves accumulated fields when optional terminal snapshot fields are omitted', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    { type: 'response.output_item.added', item: { ...toolItem, arguments: '{"path":"one.txt"}' } },
    { type: 'response.function_call_arguments.done' },
    { type: 'response.output_item.done', item: { type: 'function_call' } },
    { type: 'response.completed' },
  ]))
  const reply = await runEvents()
  assert.equal(reply.tool_calls.length, 1)
  assert.equal(reply.tool_calls[0].id, 'call')
  assert.equal(reply.tool_calls[0].function.name, 'read_file')
  assert.equal(reply.tool_calls[0].function.arguments, '{"path":"one.txt"}')
})
test('Responses appends many refusal deltas once and deduplicates all final snapshots', async (t) => {
  const text = 'no'.repeat(1000)
  const item = { type: 'message', content: [{ type: 'refusal', refusal: text }] }
  t.mock.method(globalThis, 'fetch', async () => eventsResponse([
    ...Array.from({ length: 1000 }, () => ({ type: 'response.refusal.delta', delta: 'no' })),
    { type: 'response.refusal.done', refusal: text },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { output: [item] } },
  ]))
  const emitted = []
  const reply = await runEvents((event) => emitted.push(event.text))
  assert.equal(reply.content, text)
  assert.equal(emitted.join(''), text)
  assert.equal(reply.refusal, true)
})
test('Responses rejects malformed terminal containers with safe format errors', async (t) => {
  let events
  t.mock.method(globalThis, 'fetch', async () => eventsResponse(events))
  for (const event of [
    null, [], 1, {}, { type: 1 },
    { type: 'response.output_item.added', item: {} },
    { type: 'response.output_item.done', item: {} },
    { type: 'response.completed', response: { output: {} } },
    { type: 'response.completed', response: { output: [null] } },
    { type: 'response.output_item.done', item: { type: 'message', content: {} } },
    { type: 'response.output_text.delta', delta: {} },
    { type: 'response.refusal.delta', delta: [] },
  ]) {
    events = [event, { type: 'response.completed' }]
    await assert.rejects(runEvents(), /Ошибка формата потока API OpenAI/)
  }
})

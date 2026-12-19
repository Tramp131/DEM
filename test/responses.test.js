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

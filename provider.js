'use strict'
// Ollama, Claude Messages and OpenAI-compatible Chat Completions.
const { retryFetch, watched } = require('./net')
const { deepseekOptions } = require('./deepseek')
const anthropicBlocks = Symbol('Anthropic message content')
const responseLimit = 2000000
const aliceUrl = 'https://ai.api.cloud.yandex.net/v1'

function aliceModels(folderId) {
  if (typeof folderId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(folderId))
    throw Error('Укажите ID каталога Yandex AI Studio')
  return ['aliceai-llm-flash', 'aliceai-llm'].map(
    (model) => 'gpt://' + folderId + '/' + model,
  )
}

function validateAliceProfile(p) {
  if (p.type !== 'openai' || p.url !== aliceUrl || p.auth)
    throw Error('Неверные настройки подключения Алисы AI')
  if (!aliceModels(p.folderId).includes(p.model))
    throw Error('Выберите модель Алисы AI из своего каталога')
}

function validateAliceKey(key) {
  if (typeof key !== 'string' || !/^[!-~]+$/.test(key))
    throw Error('Вставьте секретный API-ключ Yandex AI Studio без префикса')
}

function normalize(type, value) {
  if (!['ollama', 'openai', 'anthropic'].includes(type))
    throw Error('Неизвестный тип сервера')
  let u
  try {
    u = new URL(value.trim())
  } catch {
    throw Error('Укажите полный адрес, включая http:// или https://')
  }
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw Error('Нужен адрес HTTP(S) без пароля, параметров и якоря')
  let base = u.href.replace(/\/+$/, '')
  if (type === 'ollama') {
    base = base.replace(/\/(api(?:\/(chat|tags))?|v1)$/i, '')
  } else if (type === 'anthropic') {
    base = base.replace(/\/(messages|models)$/i, '')
    if (new URL(base).pathname === '/') base += '/v1'
  } else if (u.pathname === '/') {
    base += '/v1'
  }
  return base
}
async function request(p, path, body, signal, emit) {
  const alice = p.preset === 'alice'
  if (alice) {
    validateAliceProfile(p)
    validateAliceKey(p.key)
  }
  const url = normalize(p.type, p.url) + path
  const headers = {}
  if (alice) {
    headers.Authorization = 'Api-Key ' + p.key
    headers['OpenAI-Project'] = p.folderId
  } else if (p.type === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
    if (p.key) headers['x-api-key'] = p.key
  } else if (p.key) headers.Authorization = 'Bearer ' + p.key
  if (body) headers['Content-Type'] = 'application/json'
  let r
  try {
    const options = {
      headers,
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body),
      signal,
      redirect: 'error',
    }
    r = body
      ? await retryFetch(url, options, () => emit?.({ status: 'Сервер занят или недоступен, повторяю…', retry: true }))
      : await fetch(url, options)
  } catch {
    if (signal?.aborted)
      throw Error('Превышено время ожидания или запрос остановлен')
    throw Error(
      'Нет соединения с ' +
        new URL(url).host +
        '. Проверьте адрес, порт, доступ по сети и брандмауэр.',
    )
  }
  if (!r.ok) {
    let details = ''
    try {
      const payload = await r.json()
      const d = payload.error || (alice ? payload.message : undefined)
      details = typeof d === 'string' ? d : d?.message || ''
    } catch {}
    if (typeof details !== 'string') details = ''
    if (p.key) details = details.split(p.key).join('•••')
    const aliceErrors = {
      401: 'Проверьте API-ключ Yandex AI Studio и его срок действия',
      403: 'Проверьте ID каталога, права сервисного аккаунта и оплату Yandex AI Studio',
      404: 'Проверьте ID каталога и доступность модели в Yandex AI Studio',
      429: 'Превышена квота Yandex AI Studio',
      503: 'Yandex AI Studio временно недоступна',
      504: 'Yandex AI Studio не ответила вовремя',
    }
    const failure = Error(
      'HTTP ' +
        r.status +
        ' · ' +
        ((alice && aliceErrors[r.status]) ||
          {
            401: 'Проверьте ключ API',
            403: 'Доступ запрещён',
            429: 'Превышен лимит запросов',
          }[r.status] ||
          details.slice(0, 250) ||
          (alice
            ? 'Проверьте ID каталога, модель и параметры запроса'
            : 'Проверьте тип сервера и путь API')),
    )
    if (alice) failure.status = r.status
    if (
      body?.tools &&
      [400, 404, 422, 501].includes(r.status) &&
      (/(?:does not support|doesn't support|unsupported|not support(?:ed)?|not available for) (?:the |any )?(?:tools?|function[ _-]calling)|(?:tools?|function[ _-]calling).{0,80}(?:not (?:supported|available|allowed)|unsupported)/i.test(details) ||
        (alice && /(?:unsupported|unknown|unrecognized) parameter:\s*["'`]?tools\b/i.test(details)))
    ) {
      failure.toolsUnsupported = true
    }
    throw failure
  }
  return r
}
async function models(p) {
  const local = p.type === 'ollama'
  const path = local ? '/api/tags' : '/models'
  const signal = AbortSignal.timeout(15000)
  const names = new Set()
  const cursors = new Set()
  let query = ''
  do {
    const r = await request(p, path + query, null, signal)
    const json = await r.json().catch(() => null)
    const list = local ? json?.models : json?.data
    if (!Array.isArray(list))
      throw Error('Сервер не вернул список моделей. Проверьте тип API.')
    for (const item of list) {
      const name = local ? item?.name : item?.id
      if (typeof name === 'string' && name.trim()) names.add(name)
    }
    if (p.type !== 'anthropic' || !json.has_more) break
    const cursor = json.last_id
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor))
      throw Error('Сервер вернул неверный курсор списка моделей')
    cursors.add(cursor)
    query = '?after_id=' + encodeURIComponent(cursor)
  } while (true)
  return [...names].sort()
}
async function* lines(stream) {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const packet of stream) {
    rest += decoder.decode(packet, { stream: true })
    const parts = rest.split('\n')
    rest = parts.pop()
    yield* parts
    if (rest.length > 4000000) throw Error('Слишком большой фрагмент ответа')
  }
  rest += decoder.decode()
  if (rest.trim()) yield rest
}

async function* aliceStream(stream, signal) {
  try {
    yield* stream
  } catch {
    if (signal?.aborted)
      throw Error('Превышено время ожидания или запрос остановлен')
    throw Error('Соединение с Yandex AI Studio прервано до конца ответа')
  }
}

function parseEvent(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    throw Error('Ошибка формата потока. Проверьте выбранный API.')
  }
}

async function* sseEvents(stream) {
  let data = ''
  for await (const line of lines(stream)) {
    if (!line.trim() && data) {
      yield parseEvent(data)
      data = ''
    }
    if (!line.startsWith('data:')) continue
    data += line.slice(5).trimStart() + '\n'
    if (data.length > 4000000) throw Error('Слишком большой фрагмент ответа')
  }
  if (data) yield parseEvent(data)
}

function anthropicBody(model, messages, tools) {
  const body = { model, messages: [], stream: true, max_tokens: 8192 }
  const system = []
  for (const message of messages) {
    const { role, content } = message
    if (role === 'system') {
      if (content) system.push(content)
      continue
    }
    if (role === 'tool') {
      const result = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id,
        content,
      }
      const previous = body.messages.at(-1)
      if (
        previous?.role === 'user' &&
        previous.content[0]?.type === 'tool_result'
      )
        previous.content.push(result)
      else body.messages.push({ role: 'user', content: [result] })
      continue
    }
    const blocks = message[anthropicBlocks] || [
      ...(content ? [{ type: 'text', text: content }] : []),
      ...(message.tool_calls || []).map((call) => ({
        type: 'tool_use',
        id: call.id,
        name: call.function.name,
        input:
          typeof call.function.arguments === 'string'
            ? JSON.parse(call.function.arguments)
            : call.function.arguments,
      })),
    ]
    if (blocks.length) body.messages.push({ role, content: blocks })
  }
  if (system.length) body.system = system.join('\n\n')
  if (tools?.length)
    body.tools = tools.map(({ function: tool }) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }))
  return body
}

async function anthropicChat(p, messages, tools, signal, emit) {
  const body = anthropicBody(p.model, messages, tools)
  // Кэш префикса: в цикле действий повторно отправляется та же история.
  // Только у самого Anthropic: совместимые прокси могут отклонить поле.
  if (new URL(normalize(p.type, p.url)).hostname === 'api.anthropic.com')
    body.cache_control = { type: 'ephemeral' }
  const r = await request(p, '/messages', body, signal, emit)
  const reply = { role: 'assistant', content: '' }
  const blocks = new Map()
  const calls = []
  let reason
  let done = false
  let thinking = false
  let size = 0
  for await (const event of sseEvents(watched(r.body, signal))) {
    if (event.type === 'error') {
      if (event.error?.type === 'overloaded_error')
        throw Error('Сервер Claude перегружен')
      throw Error('Сервер Claude прервал генерацию')
    }
    if (event.type === 'message_stop') {
      done = true
      break
    }
    if (event.type === 'message_delta')
      reason = event.delta?.stop_reason || reason
    if (event.type === 'content_block_start') {
      const block = event.content_block
      blocks.set(event.index, { block, arguments: '', complete: false })
      if (block.type === 'text' && block.text) {
        reply.content += block.text
        emit({ text: block.text })
      }
      if (block.type === 'thinking' && !thinking) {
        thinking = true
        emit({ status: 'Модель обдумывает ответ…' })
      }
      size += JSON.stringify(block).length
    }
    const current = blocks.get(event.index)
    if (current && event.type === 'content_block_delta') {
      const delta = event.delta
      if (delta.type === 'text_delta') {
        current.block.text += delta.text
        reply.content += delta.text
        emit({ text: delta.text })
        size += delta.text.length
      }
      if (delta.type === 'input_json_delta') {
        current.arguments += delta.partial_json
        size += delta.partial_json.length
      }
      if (delta.type === 'thinking_delta') {
        current.block.thinking += delta.thinking
        size += delta.thinking.length
      }
      if (delta.type === 'signature_delta') {
        current.block.signature =
          (current.block.signature || '') + delta.signature
        size += delta.signature.length
      }
    }
    if (current && event.type === 'content_block_stop') current.complete = true
    if (size > responseLimit) throw Error('Ответ превысил ограничение DEM')
  }
  if (!done || [...blocks.values()].some((value) => !value.complete))
    throw Error('Соединение прервано до конца ответа')
  const content = []
  const sortedBlocks = [...blocks].sort(([a], [b]) => a - b)
  for (const [, { block, arguments: input }] of sortedBlocks) {
    if (block.type === 'tool_use') {
      if (reason === 'max_tokens')
        throw Error(
          'Модель достигла лимита длины при подготовке вызова инструмента',
        )
      if (input) block.input = parseEvent(input)
      calls.push({
        type: 'function',
        id: block.id,
        function: { name: block.name, arguments: JSON.stringify(block.input) },
      })
    }
    content.push(block)
  }
  if (calls.length > 12) throw Error('Ответ превысил ограничение DEM')
  if (calls.length) {
    reply.tool_calls = calls
    reply[anthropicBlocks] = content
  }
  return finishReply(reply, reason === 'max_tokens' ? 'length' : reason, emit)
}

function finishReply(reply, reason, emit) {
  if (!reply.tool_calls?.length && !reply.content.trim())
    throw Error(
      'Нет текста в ответе. Проверьте настройки модели и длину контекста.',
    )
  if (reason === 'length') {
    Object.defineProperty(reply, 'truncated', { value: true })
    emit({ text: '\n\n*Ответ ограничен моделью по длине.*' })
  }
  return reply
}

async function chat(p, messages, tools, signal, emit, requireCommand = false, outputSchema) {
  if (p.type === 'anthropic')
    return anthropicChat(p, messages, tools, signal, emit)
  const native = p.type === 'ollama'
  const body = { model: p.model, messages, stream: true }
  if (native && outputSchema) body.format = outputSchema
  if (native && p.contextLength) body.options = { num_ctx: p.contextLength }
  if (tools?.length) body.tools = tools
  if (
    p.type === 'openai' &&
    new URL(normalize(p.type, p.url)).hostname === 'api.deepseek.com'
  )
    deepseekOptions(body, messages, tools, requireCommand)
  const r = await request(
    p,
    native ? '/api/chat' : '/chat/completions',
    body,
    signal,
    emit,
  )
  const reply = { role: 'assistant', content: '' },
    calls = [],
    reasoningDetails = []
  let done = false,
    reason,
    thinking = '',
    metadataSize = 0,
    refused = false
  const stream = p.preset === 'alice'
    ? aliceStream(watched(r.body, signal), signal)
    : watched(r.body, signal)
  for await (let raw of lines(stream)) {
    raw = raw.trim()
    if (!raw || (!native && !raw.startsWith('data:'))) continue
    if (!native) raw = raw.slice(5).trim()
    if (raw === '[DONE]') {
      done = true
      break
    }
    const obj = parseEvent(raw)
    if (obj.error)
      throw Error(
        'Сервер прервал генерацию. Проверьте модель и доступную память.',
      )
    const delta = native ? obj.message : obj.choices?.[0]?.delta
    const reasoning = native
      ? delta?.thinking
      : (delta?.reasoning_content ?? delta?.reasoning)
    if (typeof reasoning === 'string' && reasoning) {
      if (!thinking) emit({ status: 'Модель обдумывает ответ…' })
      thinking += reasoning
    }
    if (!native && typeof delta?.refusal === 'string') {
      refused = true
      reply.content += delta.refusal
      emit({ text: delta.refusal })
    }
    if (typeof delta?.content === 'string' && delta.content) {
      reply.content += delta.content
      emit({ text: delta.content })
    }
    if (!native && Array.isArray(delta?.reasoning_details)) {
      reasoningDetails.push(...delta.reasoning_details)
      metadataSize += JSON.stringify(delta.reasoning_details).length
    }
    for (const part of delta?.tool_calls || []) {
      metadataSize += JSON.stringify(part).length
      if (native) calls.push(part)
      else {
        const index = part.index ?? 0
        if (!Number.isInteger(index) || index < 0 || index >= 12)
          throw Error('Ответ превысил ограничение DEM')
        const c = (calls[index] ??= {
          type: 'function',
          id: '',
          function: { name: '', arguments: '' },
        })
        c.id += part.id || ''
        c.function.name += part.function?.name || ''
        c.function.arguments += part.function?.arguments || ''
        if (part.extra_content?.google?.thought_signature)
          c.extra_content = part.extra_content
      }
    }
    if (
      calls.length > 12 ||
      reply.content.length + thinking.length + metadataSize > responseLimit
    )
      throw Error('Ответ превысил ограничение DEM')
    reason =
      (native ? obj.done_reason : obj.choices?.[0]?.finish_reason) || reason
    if (native && obj.done) {
      done = true
      break
    }
  }
  if (!done && !reason) throw Error('Соединение прервано до конца ответа')
  if (calls.length && !refused) {
    if (reason === 'length')
      throw Error(
        'Модель достигла лимита длины при подготовке вызова инструмента',
      )
    reply.tool_calls = calls.filter(Boolean)
    if (reasoningDetails.length) reply.reasoning_details = reasoningDetails
    else if (thinking)
      reply[native ? 'thinking' : 'reasoning_content'] = thinking
  }
  if (refused) reply.refusal = true
  return finishReply(reply, reason, emit)
}
module.exports = {
  normalize,
  models,
  chat,
  aliceUrl,
  aliceModels,
  validateAliceProfile,
  validateAliceKey,
}

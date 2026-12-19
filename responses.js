'use strict'

const endpoint = 'https://api.openai.com/v1'

const knownCodes = new Set([
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'subscription_sharing_user_unavailable',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
  'model_not_found',
  'model_not_available',
  'unsupported_model',
  'invalid_model',
  'invalid_request_error',
  'rate_limit_exceeded',
  'server_error',
  'internal_error',
  'invalid_api_key',
  'authentication_error',
  'permission_error',
  'insufficient_quota',
])
function safeCode(value) {
  return typeof value === 'string' && knownCodes.has(value) ? value : ''
}
function apiError(status, code = '') {
  code = safeCode(code)
  if (!status)
    status =
      {
        subscription_sharing_user_not_eligible: 403,
        subscription_sharing_usage_limit_exceeded: 429,
        subscription_sharing_usage_unavailable: 503,
        subscription_sharing_unsupported_capability: 400,
        subscription_sharing_route_not_supported: 403,
        subscription_sharing_invalid_user: 401,
        subscription_sharing_user_unavailable: 503,
        chatpass_v2_scope_not_authorized: 403,
        chatpass_v2_invalid_authorization_context: 403,
      }[code] || 400
  let action
  if (code === 'subscription_sharing_user_not_eligible')
    action =
      'План ChatGPT недоступен для этой учётной записи или политики. Проверьте другой способ подключения.'
  else if (code === 'subscription_sharing_usage_limit_exceeded')
    action =
      'Лимит использования достигнут. Приостановите запросы и проверьте использование ChatGPT.'
  else if (status === 429)
    action = 'Достигнут лимит запросов. Подождите перед повтором.'
  else if (
    code === 'subscription_sharing_usage_unavailable' ||
    code === 'subscription_sharing_user_unavailable' ||
    status === 503 ||
    status >= 500
  )
    action = 'Временный отказ сервиса. Сохраните подключение и повторите позже.'
  else if (code === 'subscription_sharing_unsupported_capability')
    action =
      'Выбранная модель или возможность запроса не поддерживается. Уберите неподдерживаемый параметр или инструмент.'
  else if (code === 'subscription_sharing_route_not_supported')
    action = 'Этот маршрут не разрешён. Используйте Responses API.'
  else if (code === 'subscription_sharing_invalid_user' || status === 401)
    action = 'Сессия ChatGPT не подтверждена. Войдите снова.'
  else if (
    code === 'chatpass_v2_scope_not_authorized' ||
    code === 'chatpass_v2_invalid_authorization_context'
  )
    action =
      'Разрешение входа не подходит для запроса. Переподключите ChatGPT и проверьте разрешения.'
  else if (status === 403)
    action =
      'Доступ запрещён политикой или регионом. Проверьте доступность ChatGPT для этого подключения.'
  else if (/model|engine/i.test(code) || status === 404)
    action = 'Модель недоступна. Обновите список моделей и выберите доступную.'
  else if (status === 400)
    action =
      'Запрос не принят. Проверьте выбранную модель, инструменты и параметры.'
  else action = 'Проверьте подключение и попробуйте ещё раз.'

  const err = Error(
    'HTTP ' + status + (code ? ' · ' + code : '') + '. ' + action,
  )
  err.status = status
  if (code) err.code = code
  if (status === 401 || code === 'subscription_sharing_invalid_user')
    err.expired = true
  return err
}

function token(p) {
  if (!p || typeof p.key !== 'string' || !p.key.trim())
    throw Error('Войдите через ChatGPT')
  return p.key
}

async function request(path, key, body, signal) {
  const headers = { Authorization: 'Bearer ' + key }
  if (body) headers['Content-Type'] = 'application/json'
  let response
  try {
    response = await fetch(endpoint + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body && JSON.stringify(body),
      signal,
      redirect: 'error',
    })
  } catch (e) {
    if (signal?.aborted) throw Error('Запрос остановлен')
    let cause = e,
      redirect = false
    while (cause) {
      if (/redirect/i.test(String(cause.message || ''))) redirect = true
      cause = cause.cause
    }
    if (redirect)
      throw Error('Сервер перенаправил запрос; перенаправления запрещены')
    throw Error('Не удалось соединиться с API OpenAI')
  }
  if (!response.ok) {
    let data
    try {
      data = await response.json()
    } catch {}
    const code = data?.error?.code || data?.code
    throw apiError(response.status, code)
  }
  return response
}

async function models(p) {
  const r = await request('/models', token(p), null, AbortSignal.timeout(15000))
  const json = await r.json().catch(() => ({}))
  if (!Array.isArray(json.models)) throw Error('API не вернул каталог моделей')
  return json.models
    .filter(
      (m) => m?.visibility === 'list' && typeof m.slug === 'string' && m.slug,
    )
    .map((m) => ({
      id: m.slug,
      name: typeof m.display_name === 'string' ? m.display_name : m.slug,
    }))
}

function asInput(messages) {
  const input = []
  for (const message of messages || []) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: String(message.content ?? ''),
      })
      continue
    }
    input.push({ role: message.role, content: message.content ?? '' })
    for (const call of message.tool_calls || [])
      input.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments:
          typeof call.function.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call.function.arguments ?? {}),
      })
  }
  return input
}

function asTools(tools) {
  return (tools || []).map((tool) => ({
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
  }))
}

async function* lines(stream) {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true })
    const parts = rest.split('\n')
    rest = parts.pop()
    yield* parts
    if (rest.length > 4000000) throw Error('Слишком большой фрагмент ответа')
  }
  rest += decoder.decode()
  if (rest.trim()) yield rest
}

async function chat(p, messages, tools, signal, emit) {
  const body = {
    model: p.model,
    input: asInput(messages),
    store: false,
    stream: true,
  }
  if (tools?.length) body.tools = asTools(tools)
  const r = await request('/responses', token(p), body, signal)
  if (!r.body) throw Error('API не вернул поток ответа')
  let content = '',
    completed = false
  const calls = new Map()
  for await (let raw of lines(r.body)) {
    raw = raw.trim()
    if (!raw || !raw.startsWith('data:')) continue
    raw = raw.slice(5).trim()
    if (raw === '[DONE]') break
    let event
    try {
      event = JSON.parse(raw)
    } catch {
      throw Error('Ошибка формата потока API OpenAI')
    }
    if (event.type === 'response.output_text.delta') {
      if (typeof event.delta === 'string') {
        content += event.delta
        emit({ text: event.delta })
      }
    } else if (
      event.type === 'response.output_item.added' &&
      event.item?.type === 'function_call'
    ) {
      calls.set(event.output_index, {
        id: event.item.call_id,
        name: event.item.name,
        arguments: event.item.arguments || '',
      })
    } else if (event.type === 'response.function_call_arguments.delta') {
      const call = calls.get(event.output_index)
      if (call) call.arguments += event.delta || ''
    } else if (
      event.type === 'response.output_item.done' &&
      event.item?.type === 'function_call'
    ) {
      const call = calls.get(event.output_index) || {}
      calls.set(event.output_index, {
        ...call,
        id: event.item.call_id || call.id,
        name: event.item.name || call.name,
        arguments: event.item.arguments ?? call.arguments ?? '',
      })
    } else if (
      event.type === 'response.failed' ||
      event.type === 'response.incomplete' ||
      event.type === 'error'
    ) {
      const error = event.response?.error || event.error || event
      throw apiError(error.status, error.code)
    } else if (event.type === 'response.completed') completed = true
    if (calls.size > 12 || content.length > 2000000)
      throw Error('Ответ превысил ограничение DEM')
  }
  if (!completed) throw Error('Поток завершился до response.completed')
  const toolCalls = [...calls.values()].map((call) => ({
    type: 'function',
    id: call.id,
    function: { name: call.name, arguments: call.arguments },
  }))
  if (toolCalls.length)
    return { role: 'assistant', content, tool_calls: toolCalls }
  if (!content.trim()) throw Error('В ответе нет текста')
  return { role: 'assistant', content }
}

module.exports = { models, chat }

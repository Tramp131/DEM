'use strict'
// Повторы до начала ответа и контроль «молчащего» потока.
const { setTimeout: sleep } = require('node:timers/promises')

// Изменяемые значения: тесты сокращают паузы.
const settings = { delays: [1000, 3000], firstChunk: 600000, nextChunk: 300000 }
const notConnected = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

function connectFailed(error) {
  for (let e = error; e; e = e.cause)
    if (notConnected.has(e.code) || e.errors?.some((x) => notConnected.has(x.code))) return true
  return false
}

// Повторяем только то, что сервер заведомо не начал выполнять: нет соединения,
// перегрузка или явная просьба повторить позже. Обрыв после отправки не повторяем.
async function retryFetch(url, options, onRetry) {
  for (let attempt = 0; ; attempt++) {
    let response, failure
    try {
      response = await fetch(url, options)
    } catch (error) {
      failure = error
    }
    let wait = settings.delays[attempt]
    let retry = wait !== undefined && !options.signal?.aborted
    if (retry && failure) retry = connectFailed(failure)
    else if (retry) {
      const after = response.headers.get('retry-after')
      const seconds = after === null ? NaN : Number(after)
      if (Number.isFinite(seconds)) wait = Math.max(0, seconds) * 1000
      retry = ([502, 503, 529].includes(response.status) ||
        (response.status === 429 && Number.isFinite(seconds))) && wait <= 30000
    }
    if (!retry) {
      if (failure) throw failure
      return response
    }
    await response?.body?.cancel().catch(() => {})
    onRetry?.()
    await sleep(wait, undefined, { signal: options.signal })
  }
}

async function* watched(stream, signal) {
  // У ReadableStream отмена через reader обрывает соединение даже во время
  // ожидания. return() асинхронного итератора ждал бы следующего фрагмента.
  const reader = stream.getReader?.()
  const iterator = reader
    ? { next: () => reader.read(), return: () => reader.cancel() }
    : stream[Symbol.asyncIterator]()
  let limit = settings.firstChunk
  let finished = false
  try {
    for (;;) {
      let timer, step
      const silence = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(
          Error('Модель перестала отвечать. Проверьте сервер и повторите запрос.'), { idle: true })), limit)
      })
      try {
        step = await Promise.race([iterator.next(), silence])
      } catch (error) {
        if (error.idle) throw error
        if (signal?.aborted) throw Error('Превышено время ожидания или запрос остановлен')
        throw Error('Соединение прервано до конца ответа')
      } finally {
        clearTimeout(timer)
      }
      if (step.done) {
        finished = true
        return
      }
      limit = settings.nextChunk
      yield step.value
    }
  } finally {
    // При обрыве или остановке чтения закрываем соединение, не дожидаясь сервера.
    if (!finished) Promise.resolve(iterator.return?.()).catch(() => {})
  }
}

module.exports = { retryFetch, watched, settings }

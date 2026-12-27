'use strict'
// Различия провайдеров для цикла агента и особенности отдельных API.
const api = require('./provider')
const responses = require('./responses')
const { limitFor } = require('./context')

function adapterFor(p) {
  return {
    backend: p.type === 'responses' ? responses : api,
    contextLimit: limitFor(p),
    toolMessage(call, name, content) {
      return p.type === 'ollama'
        ? { role: 'tool', tool_name: name, content }
        : { role: 'tool', tool_call_id: call.id, content }
    },
  }
}

module.exports = { adapterFor }

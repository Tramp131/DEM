'use strict'
// DeepSeek disallows a named tool selection in thinking mode. Force
// only the initial proposal, never the reply that interprets the output.
function deepseekOptions(body, messages, tools, requireCommand) {
  if (requireCommand && tools?.some((t) => t.function.name === 'run_command')) {
    body.tool_choice = { type: 'function', function: { name: 'run_command' } }
    body.thinking = { type: 'disabled' }
  } else if (
    (tools?.length || messages.some((m) => m.role === 'tool')) &&
    messages.some((m) => m.role === 'assistant' && !m.reasoning_content)
  ) {
    body.thinking = { type: 'disabled' }
  }
}
module.exports = { deepseekOptions }

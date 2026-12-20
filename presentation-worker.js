'use strict'
// Parse and write untrusted archives outside the Electron event loop. This
// worker receives only document data and typed operations, never account credentials.
const { parentPort, workerData, Worker } = require('node:worker_threads')
async function run({ action, data, payload, images, slide }) {
  const office = require('./presentation')
  if (action === 'create') return office.createPresentation(payload, images)
  const source = Buffer.from(data)
  if (action === 'edit') return office.editPresentation(source, payload, images)
  switch (action) {
    case 'inspect':
    case 'preview':
    case 'outline': return office.inspectPresentation(source, { mode: action, slide })
    case 'pdf': {
      const deck = office.inspectPresentation(source)
      if (deck.slides.length > 40)
        throw Error('Для экспорта PDF разделите презентацию на части до 40 слайдов')
      return deck
    }
    default: throw Error('Неизвестная операция с документом')
  }
}
function officeTask(task, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: task, env: {}, resourceLimits: { maxOldGenerationSizeMb: 384, stackSizeMb: 4 },
    })
    let finished = false
    const cancel = () => finish(Error('Остановлено'))
    const timer = setTimeout(() => finish(Error('Истекло время обработки презентации')), 60000)
    function finish(err, value) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      worker.terminate().catch(() => {})
      if (err) reject(err)
      else resolve(value instanceof Uint8Array ? Buffer.from(value) : value)
    }
    signal?.addEventListener('abort', cancel, { once: true })
    worker.once('message', ({ value, error }) => finish(error ? Error(error) : null, value))
    worker.once('error', () => finish(Error('Не удалось обработать презентацию')))
    worker.once('exit', () => finish(Error('Обработка презентации прервана')))
  })
}
if (parentPort && require.main === module) {
  run(workerData).then(
    value => parentPort.postMessage({ value }),
    error => parentPort.postMessage({ error: error.message || 'Ошибка формата PPTX' }),
  )
}
module.exports = { officeTask }

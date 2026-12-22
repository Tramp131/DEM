'use strict'
const aliceWindowUrl = 'https://alice.yandex.ru/'
const aliceWindowLabel = 'Алиса AI · бесплатно'

// Only a prior opt-in to the automatic web chat carries over. Old manual,
// local and paid helpers must never start sending user text to the website.
function alicePrefs() {
  const saved = state.alice
  const on = saved?.mode === 'free' && saved.improve !== false &&
    ['window', 'extension'].includes(saved.helperId)
  return { mode:on ? 'free' : 'off', helperId:'window', improve:on }
}
let aliceSaving = false
function syncAliceQuick(prefs) {
  $('#aliceQuick').checked = prefs.mode === 'free'
  syncAliceQuickLock()
}
function syncAliceQuickLock() {
  $('#aliceQuick').disabled = aliceSaving || busy || running || submitting || importing
}
async function toggleAliceQuick() {
  const checked = $('#aliceQuick').checked
  if (aliceSaving || locked()) return syncAliceQuick(alicePrefs())
  const previous = state.alice
  aliceSaving = true
  state.alice = { mode:checked ? 'free' : 'off', helperId:'window', improve:checked }
  update()
  try {
    await persist()
  } catch (error) {
    // A failed write must never authorize additional transmissions.
    if (checked) state.alice = previous
    notify('Не удалось сохранить настройку Алисы. ' + error.message)
  } finally {
    aliceSaving = false
    update()
  }
}
// Paid Alice is an ordinary, explicitly selected connection.
function effectiveServer() { return server() }
function effectiveModel() { return state.model }
function coachRoute(p, prefs) {
  if (prefs.mode === 'free') return { mode:'window', direct:!p }
}
function coachNotice(p, text, web) {
  const element = $('#aliceNotice')
  const route = coachRoute(p, alicePrefs())
  element.hidden = true
  if (!text || enabled || pending.length || !route || (web && !(route.direct && web.autoSearch))) return
  if (!web) {
    try { if (studioIntent(text, [])) return } catch { return }
  }
  element.hidden = false
  element.textContent = 'DEM отправит текст в бесплатный чат Алисы на ' + aliceWindowUrl +
    (route.direct ? '. Ответ Алисы появится в DEM.' : '. Затем ответит ' + modelName(p, effectiveModel(p)) + '.')
}
async function prepareTurn(route, text) {
  let result
  try {
    result = await dem.coach({ mode:'window', direct:route.direct, text, context:[] })
  } catch (error) {
    if (stream.cancelled) return { cancelled:true }
    // A helper outage never selects another provider or causes a paid retry.
    if (route.direct) throw error
    return {}
  }
  if (stream.cancelled || result?.cancelled) return { cancelled:true }
  if (route.direct) {
    if (!result?.reply) throw Error('Не удалось получить ответ Алисы.')
    return { reply:result.reply }
  }
  return typeof result?.advice === 'string' && result.advice.trim() ? { advice:result.advice } : {}
}

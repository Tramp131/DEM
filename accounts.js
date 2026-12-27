'use strict'
const api = require('./provider')
const { localUrl } = require('./alice-prompts')
const responses = require('./responses')
const oauth = require('./oauth')
const { randomUUID } = require('node:crypto')
const presets = [
  {
    id: 'openai',
    name: 'ChatGPT',
    vendor: 'OpenAI',
    type: 'openai',
    url: 'https://api.openai.com/v1',
    keys: 'https://platform.openai.com/api-keys',
    prefix: 'openai/gpt-',
    examples: ['gpt-4.1-mini', 'gpt-4o-mini'],
  },
  {
    id: 'claude',
    name: 'Claude',
    vendor: 'Anthropic',
    type: 'anthropic',
    url: 'https://api.anthropic.com/v1',
    keys: 'https://platform.claude.com/keys/api-keys',
    prefix: 'anthropic/claude-',
    examples: ['claude-sonnet-4-6', 'claude-opus-4-6'],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    vendor: 'Google',
    type: 'openai',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keys: 'https://aistudio.google.com/apikey',
    prefix: 'google/gemini-',
    examples: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'glm',
    name: 'GLM',
    vendor: 'Z.ai',
    type: 'openai',
    url: 'https://api.z.ai/api/paas/v4',
    keys: 'https://z.ai/manage-apikey/apikey-list',
    prefix: 'z-ai/glm-',
    examples: ['glm-5.3', 'glm-5', 'glm-4.7', 'glm-4.6'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    type: 'openai',
    url: 'https://api.deepseek.com/v1',
    keys: 'https://platform.deepseek.com/api_keys',
    prefix: 'deepseek/deepseek-',
    examples: ['deepseek-v4-pro', 'deepseek-flash'],
  },
]
const routes = {
  router: 'https://openrouter.ai/api/v1',
  chatgpt: 'https://api.openai.com/v1',
}
const browserRoutes = new Map([
  ['alice', 'https://aistudio.yandex.ru/platform'],
  ['alice-web', 'https://alice.yandex.ru/'],
  ['usage', 'https://chatgpt.com/settings/usage'],
  ['router', 'https://openrouter.ai/settings/keys'],
])
function catalog(ids, provider) {
  const skip =
    /safeguard|embedding|image|audio|speech|transcribe|tts|realtime|search-preview|moderation|instruct|batch|video|ocr|banana|robotics|computer-use|:preview|codex|(^|-)live(-|$)/i
  const filter = (id) => !skip.test(id) && !id.includes(':')
  if (provider === 'router') {
    return presets.flatMap((spec) =>
      ids
        .filter((id) => id.startsWith(spec.prefix) && filter(id))
        .sort((a, b) => {
          const major = (id) =>
            Number(
              id.slice(spec.prefix.length).match(/^(?:[a-z]+-)?v?(\d+)/)?.[1] ||
                0,
            )
          return (
            major(b) - major(a) || b.localeCompare(a, 'en', { numeric: true })
          )
        }),
    )
  }
  if (!provider) return ids
  const spec = presets.find((x) => x.id === provider)
  const filtered = ids.filter(
    (id) => provider === 'openai' ? /^(?:gpt-image|dall-e)(?:-|$)/i.test(id) ||
      (filter(id) && /^(gpt-|o[134])/.test(id)) : filter(id),
  )
  return filtered.sort(
    (a, b) =>
      Number(spec?.examples.includes(b)) - Number(spec?.examples.includes(a)) ||
      b.localeCompare(a, 'en', { numeric: true }),
  )
}
function aliceCatalog(folderId) {
  const models = api.aliceModels(folderId)
  return {
    name: 'Алиса AI Pro',
    models,
    labels: {
      [models[0]]: 'Алиса AI Flash',
      [models[1]]: 'Алиса AI Pro',
    },
  }
}
function visibleAlice(p) {
  if (p.preset !== 'alice') return p
  try {
    api.validateAliceProfile(p)
    return { ...p, ...aliceCatalog(p.folderId) }
  } catch {
    // Leave invalid saved settings visible for removal; never repair credentials here.
    return p
  }
}
function createAccounts({ safeStorage, open, read, write, getHost }) {
  let pending
  const locks = new Set()
  const profile = (id) => {
    const p = read().find((x) => x.id === id)
    if (!p) throw Error('Выберите подключение')
    return p
  }
  const visible = () =>
    read().map(({ cipher, ...rest }) => ({
      ...visibleAlice(rest),
      hasKey: !!cipher && !rest.signedOut,
      ...(rest.type === 'ollama' && !localUrl(rest.url) ? { helperAllowed:false } : {}),
    }))
  function commit(p) {
    write([p, ...read().filter((x) => x.id !== p.id)])
    return visible()
  }
  function encrypt(value) {
    if (!safeStorage.isEncryptionAvailable())
      throw Error('Защищённое хранилище недоступно')
    try {
      return safeStorage.encryptString(value).toString('base64')
    } catch {
      throw Error('Не удалось сохранить секрет в защищённом хранилище')
    }
  }
  function secret(p) {
    if (!p?.cipher) return ''
    try {
      return safeStorage.decryptString(Buffer.from(p.cipher, 'base64'))
    } catch {
      throw Error('Не удалось открыть ключ. Подключитесь заново.')
    }
  }
  function aliceDraft(d, old) {
    if (old) api.validateAliceProfile(old)
    const folderId = typeof d.folderId === 'string' ? d.folderId.trim() : ''
    // Folder IDs become part of the visible model URI and must never contain a key.
    if (folderId && (folderId === d.key?.trim() || /^(?:AQVN|YCA[A-Za-z0-9_-]{20,}|aje[a-z0-9]{17}$)/i.test(folderId)))
      throw Error('Скопируйте ID каталога в AI Studio отдельно от ключа и его ID')
    const details = aliceCatalog(folderId)
    const { models } = details
    const chosen = typeof d.model === 'string' ? d.model.trim() : ''
    const model =
      chosen && !chosen.startsWith('gpt://')
        ? 'gpt://' + folderId + '/' + chosen
        : chosen || (old?.folderId === folderId ? old.model : models[1])
    if (!models.includes(model))
      throw Error('Выберите модель Алисы AI из своего каталога')
    const entered = typeof d.key === 'string' ? d.key.trim() : ''
    const key = d.clearKey
      ? ''
      : entered || (old?.folderId === folderId ? secret(old) : '')
    api.validateAliceKey(key)
    return {
      id: old?.id || randomUUID(),
      preset: 'alice',
      type: 'openai',
      url: api.aliceUrl,
      folderId,
      ...details,
      model,
      key,
    }
  }
  function draft(d) {
    const old = d.id ? profile(d.id) : null
    if (old?.auth)
      throw Error('Изменение адреса для входа через браузер запрещено')
    if (old && (old.preset === 'alice') !== (d.preset === 'alice'))
      throw Error('Создайте отдельное подключение для Алисы AI или другого API')
    if (d.preset === 'alice') return aliceDraft(d, old)
    const preset = presets.find((x) => x.id === d.preset)
    if (d.preset && !preset) throw Error('Неизвестный провайдер')
    const type = preset?.type || d.type
    const url = api.normalize(type, preset?.url || d.url)
    const same = old && old.type === type && old.url === url
    const key = d.clearKey ? '' : d.key?.trim() || (same ? secret(old) : '')
    if (preset && !key)
      throw Error('Вставьте ключ из кабинета ' + preset.vendor)
    if (
      key &&
      url.startsWith('http:') &&
      !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
    )
      throw Error('Для передачи ключа по сети используйте HTTPS')
    const size = d.contextLength === undefined
      ? old?.contextLength
      : String(d.contextLength).trim()
    const contextLength = size ? Number(size) : undefined
    if (contextLength !== undefined &&
        (!Number.isInteger(contextLength) || contextLength < 4096 || contextLength > 2000000))
      throw Error('Размер контекста — целое число от 4096 до 2000000')
    return {
      id: old?.id || randomUUID(),
      type,
      url,
      contextLength,
      preset: preset?.id,
      name: d.name.trim() || preset?.name || new URL(url).host,
      model: d.model.trim(),
      key,
    }
  }
  function store(data) {
    const { key, ...p } = draft(data)
    if (!p.model) throw Error('Выберите модель или введите название')
    if (key) p.cipher = encrypt(key)
    if (p.preset !== 'alice') p.models = [...new Set([p.model, ...data.models])]
    return commit(p)
  }
  async function exclusive(id, fn) {
    if (locks.has(id)) throw Error('Дождитесь завершения операции')
    locks.add(id)
    try {
      return await fn()
    } finally {
      locks.delete(id)
    }
  }
  function forgetTokens(p, record) {
    const cipher = encrypt(
      JSON.stringify({ clientId: record.clientId, subject: record.subject }),
    )
    return commit({
      ...p,
      cipher,
      signedOut: true,
      planDisabled: !!record.planDisabled,
      models: [],
      model: '',
      labels: {},
    })
  }
  async function active(id, force = false) {
    return exclusive(id, async () => {
      const p = profile(id)
      if (p.preset === 'alice') {
        api.validateAliceProfile(p)
        const key = secret(p)
        api.validateAliceKey(key)
        return { ...p, ...aliceCatalog(p.folderId), key }
      }
      if (!p.auth) return { ...p, key: secret(p) }
      if (
        !Object.hasOwn(routes, p.auth) ||
        p.url !== routes[p.auth] ||
        p.signedOut
      )
        throw Error('Войдите снова через «Подключения»')
      let record = JSON.parse(secret(p))
      if (
        p.auth === 'chatgpt' &&
        (force || record.expires < Date.now() + 90000)
      ) {
        try {
          if (!record.refresh)
            throw Object.assign(
              Error('Войдите снова в ChatGPT через «Подключения».'),
              { expired: true },
            )
          record = await oauth.renew(record)
          if (record.planDisabled)
            throw Object.assign(
              Error(
                'План ChatGPT недоступен. Проверьте разрешения в «Подключениях».',
              ),
              { expired: true },
            )
        } catch (e) {
          if (e.expired) forgetTokens(p, record)
          throw e
        }
        commit({ ...p, cipher: encrypt(JSON.stringify(record)) })
      }
      return {
        ...p,
        type: p.auth === 'chatgpt' ? 'responses' : 'openai',
        url: routes[p.auth],
        key: record.access,
      }
    })
  }
  async function refreshList(p, key) {
    let models, labels
    if (p.auth === 'chatgpt') {
      const entries = await responses.models({ key })
      models = entries.map((x) => x.id)
      labels = Object.fromEntries(entries.map((x) => [x.id, x.name]))
    } else
      models = catalog(
        await api.models({ type: 'openai', url: routes.router, key }),
        'router',
      )
    if (!models.length)
      throw Object.assign(Error('В этом аккаунте нет доступных моделей для чата.'), { catalogEmpty: true })
    return {
      ...p,
      models,
      labels,
      model: models.includes(p.model) ? p.model : models[0],
    }
  }
  async function reload(id) {
    for (let attempt = 0; ; attempt++) {
      const { key } = await active(id, attempt > 0)
      try {
        return await exclusive(id, async () => {
          const p = profile(id)
          if (!p.auth) throw Error('Выберите вход через браузер')
          try {
            return commit(await refreshList(p, key))
          } catch (e) {
            // A first 401 may only mean the access token expired. Preserve
            // this identity's catalog until the refresh attempt is exhausted.
            if (p.auth === 'chatgpt' &&
              (e.status === 403 || (e.status === 401 && attempt > 0) || e.catalogEmpty))
              commit({ ...p, model: '', models: [], labels: {} })
            throw e
          }
        })
      } catch (e) {
        if (!e.expired || attempt) throw e
      }
    }
  }
  async function login({ kind, id }) {
    if (pending) throw Error('Вход уже начат')
    const old = id ? profile(id) : null
    if (!Object.hasOwn(routes, kind) || (old && old.auth !== kind))
      throw Error('Неверный тип аккаунта')
    if (!safeStorage.isEncryptionAvailable())
      throw Error('Защищённое хранилище недоступно')
    let previous, unreadable = false
    if (old && kind === 'chatgpt') {
      try {
        previous = JSON.parse(secret(old))
        if (
          typeof previous?.subject !== 'string' || !previous.subject ||
          typeof previous?.clientId !== 'string' || !previous.clientId
        ) throw Error('Нет идентификации')
      } catch {
        previous = undefined
        unreadable = true
      }
    }
    const warning = unreadable
      ? 'Прежнее подключение сохранено отдельно. Отзыв на сервере не подтверждён. Проверьте доступ в настройках ChatGPT и удалите недоступную запись.'
      : ''
    if (previous && old.planDisabled) previous.planDisabled = true
    const controller = new AbortController()
    return exclusive(id || 'new', async () => {
      pending = controller
      try {
        const record = await oauth.begin({
          kind,
          open,
          hostId: kind === 'chatgpt' ? getHost() : undefined,
          previous,
          signal: controller.signal,
        })
        if (controller.signal.aborted) throw Error('Вход отменён')
        let ordinal = 1
        const base = kind === 'chatgpt' ? 'ChatGPT' : 'OpenRouter'
        while (read().some((x) => x.name === base + ' · ' + ordinal)) ordinal++
        const sameIdentity =
          kind === 'chatgpt' && previous &&
          previous.subject === record.subject &&
          previous.clientId === record.clientId &&
          !old.signedOut && !old.planDisabled && !record.planDisabled
        const p = {
          id: (unreadable ? undefined : id) || randomUUID(),
          name: (!unreadable && old?.name) || base + ' · ' + ordinal,
          type: kind === 'chatgpt' ? 'responses' : 'openai',
          auth: kind,
          url: routes[kind],
          cipher: encrypt(JSON.stringify(record)),
          model: sameIdentity ? old.model : '',
          models: sameIdentity ? old.models : [],
          labels: sameIdentity ? old.labels : {},
        }
        if (record.planDisabled) {
          return {
            profiles: forgetTokens(p, record),
            id: p.id,
            warning,
            error:
              'ChatGPT подтвердил вход без доступа к плану. Подключитесь заново с разрешением на использование плана или выберите API OpenAI.',
          }
        }
        // Store the rotating credential before making the first catalog request.
        commit(p)
        try {
          const next = await refreshList(p, record.access)
          return { profiles: commit(next), id: p.id, warning }
        } catch (e) {
          // A cached catalog is usable only for this confirmed identity and
          // a temporary failure. Never keep permissions rejected by the service.
          if (!(e.status >= 500 || e.status === 429 || e.temporary))
            commit({ ...p, model: '', models: [], labels: {} })
          return { profiles: visible(), id: p.id, error: e.message, warning }
        }
      } finally {
        pending = null
      }
    })
  }
  async function remove({ id, signOut }) {
    return exclusive(id, async () => {
      const p = profile(id)
      let warning = ''
      if (p.auth === 'chatgpt' && !p.signedOut) {
        let record
        try {
          record = JSON.parse(secret(p))
          if (typeof record?.subject !== 'string' || !record.subject ||
              typeof record?.clientId !== 'string' || !record.clientId)
            throw Error('Нет идентификации')
        } catch {
          // The removal confirmation still authorizes a local deletion when
          // OS storage cannot decrypt the credential. Revocation is unknown.
          write(read().filter((x) => x.id !== id))
          return { profiles: visible(), warning:
            'Сеанс удалён на этом ПК. Отзыв на сервере не подтверждён. Проверьте доступ в настройках ChatGPT.' }
        }
        if (!(await oauth.revoke(record)))
          warning =
            'Сеанс удалён на этом ПК. Отзыв на сервере не подтверждён. Проверьте доступ в настройках ChatGPT.'
        if (signOut) {
          return { profiles: forgetTokens(p, record), warning }
        }
      }
      write(read().filter((x) => x.id !== id))
      return { profiles: visible(), warning }
    })
  }
  function browser(id) {
    const url =
      presets.find((x) => x.id === id)?.keys || browserRoutes.get(id)
    if (!url) throw Error('Неизвестный кабинет')
    return open(url)
  }
  async function probe(d) {
    const p = draft(d)
    if (p.preset === 'alice') return p.models
    return catalog(await api.models(p), d.preset)
  }
  return {
    visible,
    store,
    probe,
    active,
    login,
    cancel: () => pending?.abort(),
    reload,
    remove,
    browser,
  }
}
module.exports = { createAccounts, presets, catalog }

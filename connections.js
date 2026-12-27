'use strict'
let vendors = []
const presetFor = (id) => vendors.find((x) => x.id === id)
const modelName = (p, m) =>
  typeof p?.labels?.[m] === 'string' ? p.labels[m] : m
function syncProfiles(next) {
  profiles = next
  const p = server()
  if (state.server && (!p || p.signedOut || p.planDisabled || !p.models.includes(state.model))) {
    state.server = null
    state.model = null
    verified = ''
    enabled = false
    update()
    return persist()
  }
}
function settings() {
  if (locked()) return
  const saved = profiles
    .map((p) =>
      entry(
        p.type === 'ollama' ? 'server' : 'cloud',
        p.name,
        p.planDisabled
          ? 'Нет доступа к плану'
          : p.signedOut
            ? 'Выполнен выход'
            : (p.preset === 'alice' ? 'Платный API · ' + p.folderId :
                p.auth === 'chatgpt' ? 'План ChatGPT' : new URL(p.url).host) +
              ' · ' +
              p.models.length +
              ' мод.',
        p.id === state.server,
      ),
    )
    .join('')
  const services = vendors
    .map(
      (p, i) =>
        '<div class="provider" data-provider="' +
        p.id +
        '"><button class="preset" title="Ввести ключ API"><span class="monogram">' +
        ['G', 'C', '✦', 'Z', 'D'][i] +
        '</span><span>' +
        esc(p.name) +
        '<small>' +
        esc(p.vendor) +
        '</small></span></button>' +
        (p.id === 'openai'
          ? '<button class="signin" id="chatgptLogin">Continue with ChatGPT</button>'
          : '') +
        '<button class="getKey" title="Открыть кабинет ' +
        esc(p.vendor) +
        ' в браузере">Получить ключ ↗</button></div>',
    )
    .join('')
  popup(
    'Подключения',
    '<section id="connectionsView">' +
      (saved
        ? '<div class="section-title">Сохранённые подключения</div><div class="saved">' +
          saved +
          '</div>'
        : '') +
      '<div class="row destinations"><button id="native">' +
      icon('server') +
      'Ollama</button><button id="customApi">' +
      icon('plug-zap') +
      'Свой API</button><button id="alicePro" title="Платный API Yandex Cloud">' +
      icon('sparkles') +
      'Алиса AI Pro</button></div>' +
      '<div class="gateway"><div><strong>Один вход для пяти семейств</strong><small>Запросы пройдут через OpenRouter. Оплата с отдельного баланса OpenRouter.</small></div><button id="routerLogin" class="primary">Войти в OpenRouter ↗</button></div>' +
      '<div class="section-title">Напрямую у провайдера</div>' +
      services +
      '<small class="fineprint">Для ChatGPT можно использовать свой план, если он поддерживает такой вход. Для прямого API нажмите на название и вставьте ключ из кабинета провайдера.</small></section>',
  )
  dialog.scrollTop = 0
  $$('.saved .entry').forEach(
    (el, i) =>
      (el.onclick = () => {
        const p = profiles[i]
        if (p.preset === 'alice') editAlicePro(p)
        else if (p.auth) manageAccount(p)
        else editServer(p)
      }),
  )
  click('#native', () => editServer())
  click('#customApi', () =>
    editServer({
      type: 'openai',
      name: 'Свой API',
      url: '',
      models: [],
      model: '',
    }),
  )
  click('#alicePro', () => editAlicePro())
  click('#routerLogin', () => signIn('router'))
  click('#chatgptLogin', () => signIn('chatgpt'))
  $$('.provider').forEach((el, i) => {
    const vendor = vendors[i]
    function direct() {
      editServer({
        ...vendor,
        id: undefined,
        preset: vendor.id,
        name: vendor.vendor,
        models: vendor.examples,
        model: vendor.examples[0],
      })
    }
    el.querySelector('.preset').onclick = direct
    el.querySelector('.getKey').onclick = () => {
      direct()
      return dem.browser(vendor.id)
    }
  })
}
function editAlicePro(p) {
  if (locked()) return
  const preferred = p?.id === state.server ? state.model : p?.model
  popup(
    'Алиса AI Pro',
    '<section id="aliceProView"><button id="back" class="subtle">' +
      icon('arrow-left') + 'Все подключения</button>' +
      '<div class="note">Платный API Yandex Cloud. Запросы к моделям оплачиваются по тарифам AI Studio. Сохранение выполняется без запросов к модели.</div>' +
      '<button id="aliceConsole" class="entry">Открыть AI Studio ↗</button>' +
      field('aliceFolderId', 'Идентификатор каталога (Folder ID)', p?.folderId || '', 'b1g…') +
      '<small class="fineprint">Скопируйте идентификатор рядом с названием каталога в AI Studio.</small>' +
      field('aliceKey', 'Секретный API-ключ', '', p?.hasKey ? 'Сохранён · введите новый для замены' : 'Введите API-ключ', 'password') +
      '<small class="fineprint">Нужна секретная часть API-ключа с доступом к генерации текста.</small>' +
      '<label for="aliceModel">Модель</label><select id="aliceModel">' +
      '<option value="aliceai-llm">Алиса AI Pro</option>' +
      '<option value="aliceai-llm-flash">Алиса AI Flash</option></select>' +
      end('Сохранить', p ? '<button class="danger" id="aliceDelete">Удалить</button>' : '') +
      '</section>',
  )
  dialog.scrollTop = 0
  const folder = $('#aliceFolderId'), key = $('#aliceKey'), model = $('#aliceModel'),
    save = $('#ok'), remove = $('#aliceDelete')
  model.value = preferred?.split('/').pop() === 'aliceai-llm-flash'
    ? 'aliceai-llm-flash' : 'aliceai-llm'
  click('#back', () => {
    key.value = ''
    settings()
  })
  click('#aliceConsole', () => dem.browser('alice'))
  if (remove) click('#aliceDelete', async () => {
    if (save.disabled) return
    save.disabled = remove.disabled = true
    try {
      await removeProfile(p)
    } catch (e) {
      notify(e.message)
    } finally {
      save.disabled = remove.disabled = false
    }
  })
  click('#ok', async () => {
    if (save.disabled) return
    const folderId = folder.value.trim(), entered = key.value.trim()
    save.disabled = true
    if (remove) remove.disabled = true
    try {
      if (!folderId) throw Error('Укажите идентификатор каталога Yandex Cloud')
      if (!entered && (!p?.hasKey || folderId !== p.folderId))
        throw Error('Введите ключ API для этого каталога')
      const next = await dem.store({
        id: p?.id, preset: 'alice', folderId, key: entered, model: model.value,
      })
      key.value = ''
      if (!save.isConnected || !dialog.open) {
        await syncProfiles(next)
        return
      }
      profiles = next
      verified = ''
      await selectModel(profiles[0], profiles[0].model)
    } catch (e) {
      if (save.isConnected && dialog.open) feedback(e.message, true)
      else notify(e.message)
    } finally {
      save.disabled = false
      if (remove) remove.disabled = false
    }
  })
  dialog.addEventListener('close', () => { key.value = '' }, { once: true })
}
async function selectModel(p, model) {
  state.server = p?.id ?? null
  state.model = p ? model : null
  enabled = false
  if (!p) verified = ''
  dialog.close()
  update()
  await persist()
  input.focus()
}
async function removeProfile(p, signOut = false) {
  if (
    !confirm(
      (signOut ? 'Выйти из «' : 'Удалить подключение «') +
        p.name +
        '»? История останется.' +
        (p.auth === 'router'
          ? ' Ключ на сайте OpenRouter нужно отозвать отдельно.'
          : ''),
    )
  )
    return
  const result = await dem.remove({ id: p.id, signOut })
  profiles = result.profiles
  if (state.server === p.id) {
    state.server = null
    state.model = null
    enabled = false
    verified = ''
  }
  dialog.close()
  update()
  await persist()
  if (result.warning) notify(result.warning)
}
async function signIn(kind, id) {
  const direct = kind === 'chatgpt'
  const title = direct ? 'ChatGPT' : 'OpenRouter'
  popup(
    'Вход в ' + title,
    '<div class="signinView"><span>' +
      icon('shield-check') +
      '</span><strong>Подтвердите доступ в браузере</strong><p>После подтверждения DEM получит доступ и загрузит список моделей. Пароль остаётся у ' +
      title +
      '.</p><small>' +
      (direct
        ? 'Доступные запросы используют ваш план или кредиты ChatGPT.'
        : 'Запросы и данные пойдут через OpenRouter. В браузере можно задать лимит расходов.') +
      '</small></div>' +
      end('Отменить'),
  )
  const container = $('.signinView')
  let cancelled = false
  const cancel = () => {
    cancelled = true
    dem.cancelLogin()
    dialog.removeEventListener('cancel', cancel)
  }
  dialog.addEventListener('cancel', cancel)
  click('#close', () => {
    cancel()
    dialog.close()
  })
  click('#ok', () => {
    cancel()
    settings()
  })
  try {
    const result = await dem.login({ kind, id })
    await syncProfiles(result.profiles)
    if (cancelled || !container.isConnected || !dialog.open) return
    if (result.warning) alert(result.warning)
    const saved = profiles.find((p) => p.id === result.id)
    if (result.error) {
      manageAccount(saved)
      feedback(result.error, true)
      return
    }
    verified = saved.id
    if (direct && !state.planNotice) {
      state.planNotice = true
      await persist()
      popup(
        'Подключён план ChatGPT',
        '<p>Запросы в этом подключении будут расходовать лимит плана или кредиты ChatGPT. Управлять расходами можно в настройках ChatGPT.</p>' +
          end(
            'Выбрать модель',
            '<button id="usageLink">Управление лимитами ↗</button>',
          ),
      )
      click('#usageLink', () => dem.browser('usage'))
      click('#ok', () => chooseModel(saved.id))
    } else chooseModel(saved.id)
  } catch (e) {
    if (!cancelled && container.isConnected && dialog.open) {
      popup('Вход в ' + title, end('Назад к подключениям'))
      feedback(e.message, true)
      click('#ok', settings)
    }
  } finally {
    dialog.removeEventListener('cancel', cancel)
  }
}
function manageAccount(p) {
  const direct = p.auth === 'chatgpt'
  popup(
    p.name,
    '<div class="note">' +
      (p.planDisabled
        ? 'Использование плана ChatGPT не разрешено. Можно повторить вход или подключить ключ OpenAI.'
        : direct
          ? 'Запросы используют план ChatGPT этого аккаунта.'
          : 'Модели пяти семейств доступны через OpenRouter. Расходы списываются с его баланса.') +
      '</div>' +
      (!p.signedOut
        ? '<button class="entry" id="accountModels">' +
          icon('cpu') +
          'Выбрать модель</button><button class="entry" id="reload">' +
          icon('refresh-cw') +
          'Обновить список моделей</button>'
        : '') +
      '<button class="entry" id="again">' +
      icon('plug-zap') +
      (p.signedOut ? 'Войти' : 'Подключить заново') +
      ' ↗</button>' +
      '<button class="entry" id="manage">' +
      (direct ? 'Управлять лимитами ChatGPT' : 'Управлять ключами OpenRouter') +
      ' ↗</button>' +
      end(
        'Назад',
        '<button class="danger" id="delete">Удалить</button>' +
          (direct && !p.signedOut ? '<button id="logout">Выйти</button>' : ''),
      ),
  )
  click('#ok', settings)
  click('#again', () => signIn(p.auth, p.id))
  click('#manage', () => dem.browser(direct ? 'usage' : 'router'))
  click('#delete', () => removeProfile(p))
  if ($('#logout')) click('#logout', () => removeProfile(p, true))
  if (!p.signedOut) {
    click('#accountModels', () => chooseModel(p.id))
    click('#reload', async (e) => {
      const b = e.currentTarget
      b.disabled = true
      feedback('Обновляю список моделей…')
      try {
        await syncProfiles(await dem.catalog(p.id))
        if (b.isConnected && dialog.open) chooseModel(p.id)
      } catch (e) {
        await syncProfiles((await dem.load()).profiles)
        if (b.isConnected && dialog.open) {
          manageAccount(profiles.find((x) => x.id === p.id) || p)
          feedback(e.message, true)
        }
      } finally {
        b.disabled = false
      }
    })
  }
}
function editServer(
  p = {
    type: 'ollama',
    name: 'Ollama',
    url: 'http://localhost:11434',
    model: '',
    models: [],
  },
) {
  const spec = presetFor(p.preset)
  let list = p.models.slice(),
    clearKey = false,
    version = 0,
    checked = false,
    timer
  if (locked()) return
  popup(
    spec
      ? spec.name + ' · API'
      : p.id
        ? 'Настроить сервер'
        : 'Подключить модель',
    '<button id="back" class="subtle">' +
      icon('arrow-left') +
      'Все подключения</button>' +
      (spec
        ? '<div class="note">Вставьте ключ ' +
          esc(spec.vendor) +
          '. DEM загрузит доступные модели. Запросы оплачиваются в кабинете провайдера.</div><button id="consoleLink" class="entry">Открыть кабинет ' +
          esc(spec.vendor) +
          ' ↗</button>'
        : '<label for="type">Тип подключения</label><select id="type"><option value="ollama">Ollama</option><option value="openai">OpenAI-совместимый API</option><option value="anthropic">Claude Messages</option></select>') +
      field('name', 'Название', p.name) +
      (spec
        ? '<small class="fineprint">' + esc(spec.url) + '</small>'
        : field('url', 'Адрес сервера', p.url, 'https://…/v1') +
          '<small id="example"></small>') +
      field(
        'key',
        'Ключ API',
        '',
        p.hasKey
          ? 'Сохранён для этого адреса'
          : spec
            ? 'Вставьте ключ'
            : 'Для Ollama обычно не нужен',
        'password',
      ) +
      (p.hasKey && !spec
        ? '<button id="clearKey">Убрать сохранённый ключ</button>'
        : '') +
      field('context', 'Размер контекста, токенов', p.contextLength || '', 'Пусто — по умолчанию сервера') +
      '<div class="row"><label for="models" class="grow">Модель</label><button id="probe">' +
      icon('refresh-cw') +
      'Получить модели</button></div>' +
      '<select id="models"></select><input id="custom" placeholder="Точное имя модели" value="' +
      esc(p.model) +
      '">' +
      (spec
        ? '<small class="fineprint" id="examples">До загрузки каталога показаны примеры. Можно ввести ID модели вручную.</small>'
        : '') +
      end(
        'Сохранить',
        p.id ? '<button class="danger" id="delete">Удалить</button>' : '',
      ),
  )
  dialog.scrollTop = 0
  const key = $('#key'),
    probe = $('#probe'),
    saveButton = $('#ok')
  click('#back', settings)
  if (spec) {
    click('#consoleLink', () => dem.browser(spec.id))
    key.focus()
  }
  const draft = () => ({
    id: p.id,
    preset: spec?.id,
    name: $('#name').value,
    url: spec?.url || $('#url').value,
    type: spec?.type || $('#type').value,
    key: key.value,
    clearKey,
    contextLength: $('#context').value,
    model: $('#models').value || $('#custom').value,
    models: list,
  })
  function display(model) {
    $('#models').innerHTML =
      list
        .map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>')
        .join('') + '<option value="">Ввести вручную</option>'
    $('#models').value = list.includes(model) ? model : ''
    $('#models').onchange = () => ($('#custom').hidden = !!$('#models').value)
    $('#models').onchange()
  }
  display(p.id && p.id === state.server ? state.model : p.model)
  function reset() {
    version++
    checked = false
    clearTimeout(timer)
    feedback('')
    saveButton.disabled = probe.disabled = false
  }
  if (!spec) {
    const type = $('#type'),
      url = $('#url')
    type.value = p.type
    function example() {
      $('#example').textContent =
        type.value === 'ollama'
          ? 'На другом ПК укажите его IP, например http://192.168.1.50:11434. Для HTTP используйте доверенную сеть.'
          : 'Введите базовый адрес API с путём до версии.'
    }
    url.oninput = () => {
      reset()
      list = []
      display('')
      $('#custom').value = ''
      key.value = ''
      key.placeholder = 'Ключ для нового адреса'
    }
    type.onchange = () => {
      const provider =
        type.value === 'ollama'
          ? { name: 'Ollama', url: 'http://localhost:11434' }
          : presetFor(type.value === 'anthropic' ? 'claude' : 'openai')
      $('#name').value = provider.name
      url.value = provider.url
      url.oninput()
      example()
    }
    example()
  }
  key.oninput = (e) => {
    reset()
    clearKey = false
    if (spec && e.inputType === 'insertFromPaste' && key.value.trim())
      timer = setTimeout(() => {
        if (key.isConnected && dialog.open) probe.click()
      }, 50)
  }
  if ($('#clearKey'))
    click('#clearKey', () => {
      reset()
      clearKey = true
      key.value = ''
      key.placeholder = 'Ключ будет удалён'
    })
  click('#probe', async () => {
    clearTimeout(timer)
    const rev = ++version,
      d = draft()
    probe.disabled = saveButton.disabled = true
    checked = false
    let rejected = false
    feedback('Получаю список моделей…')
    try {
      const found = await dem.probe(d)
      if (!key.isConnected || !dialog.open || rev !== version) return
      if (found.length || !spec) {
        list = found
        display(list.includes(d.model) ? d.model : list[0])
      }
      checked = found.length > 0
      if (spec) $('#examples').hidden = checked
      feedback(
        checked
          ? 'Доступно моделей: ' + found.length
          : d.type === 'ollama'
            ? 'На сервере нет моделей. Загрузите модель в Ollama.'
            : 'Каталог пуст. Укажите модель вручную.',
        !checked,
      )
    } catch (e) {
      if (key.isConnected && dialog.open && rev === version) {
        feedback(
          e.message +
            (spec && !/401|403/.test(e.message)
              ? ' Можно указать ID модели вручную.'
              : ''),
          true,
        )
        rejected = spec && /401|403/.test(e.message)
      }
    } finally {
      if (rev === version) {
        probe.disabled = false
        saveButton.disabled = !!rejected
      }
    }
  })
  click('#ok', async () => {
    clearTimeout(timer)
    const d = draft()
    if (
      spec &&
      key.value.trim() &&
      !checked &&
      !confirm('Каталог не проверен. Сохранить указанную модель без проверки?')
    )
      return
    saveButton.disabled = true
    try {
      profiles = await dem.store(d)
      key.value = ''
      if (!key.isConnected || !dialog.open) return
      verified = checked ? profiles[0].id : ''
      await selectModel(profiles[0], profiles[0].model)
    } catch (e) {
      if (key.isConnected && dialog.open) feedback(e.message, true)
    } finally {
      saveButton.disabled = false
    }
  })
  if (p.id) click('#delete', () => removeProfile(p))
  dialog.addEventListener(
    'close',
    () => {
      clearTimeout(timer)
      key.value = ''
    },
    { once: true },
  )
}
function chooseModel(filter) {
  if (locked()) return
  if (typeof filter !== 'string') filter = ''
  const items = profiles
    .filter((p) => !p.signedOut && !p.planDisabled)
    .flatMap((p) => p.models.map((m) => ({ p, m })))
  const hasRouter = items.some((x) => x.p.auth === 'router')
  popup(
    'Выбор модели',
    '<input id="filterModels" placeholder="Поиск по названию модели или сервера"><select id="filterServer"><option value="">Все подключения</option>' +
      profiles
        .filter((p) => !p.signedOut && !p.planDisabled)
        .map(
          (p) =>
            '<option value="' + esc(p.id) + '">' +
            esc(p.name + (p.preset === 'alice' ? ' · ' + p.folderId : '')) + '</option>',
        )
        .join('') +
      '</select>' +
      (hasRouter
        ? '<div id="families" hidden><button data-family="" class="chosen">Все</button>' +
          vendors
            .map(
              (v) =>
                '<button data-family="' +
                v.prefix +
                '">' +
                esc(v.name) +
                '</button>',
            )
            .join('') +
          '</div>'
        : '') +
      '<div id="modelResults"></div>' +
      end('Подключения'),
  )
  $('#filterServer').value = filter
  function redraw() {
    const term = $('#filterModels').value.toLowerCase().trim(),
      id = $('#filterServer').value
    const router = profiles.some((p) => p.id === id && p.auth === 'router')
    if (hasRouter) $('#families').hidden = !router
    const family = router ? $('#families .chosen').dataset.family : ''
    const result = items.filter(
      ({ p, m }) =>
        (!id || id === p.id) &&
        (!family || m.startsWith(family)) &&
        (modelName(p, m) + ' ' + p.name + ' ' + m).toLowerCase().includes(term),
    )
    if (!id && (aliceWindowLabel + ' фоновый режим ' + aliceWindowUrl).toLowerCase().includes(term))
      result.unshift({ p:null, m:null })
    $('#modelResults').innerHTML =
      result
        .map(({ p, m }) => p ?
          entry(
            p.type === 'ollama' ? 'server' : 'cloud',
            modelName(p, m),
            (p.preset === 'alice' ? 'Платный API · ' + p.folderId : p.name) +
              ' · ' + new URL(p.url).host,
            p.id === state.server && m === state.model,
          ) : entry('sparkles', aliceWindowLabel, 'Фоновый режим · ' + aliceWindowUrl, !effectiveServer()),
        )
        .join('') || '<div class="note">Подходящих моделей нет</div>'
    $$('#modelResults .entry').forEach(
      (b, i) => (b.onclick = () => selectModel(result[i].p, result[i].m)),
    )
  }
  $$('#families button').forEach(
    (b) =>
      (b.onclick = () => {
        $('#families .chosen').classList.remove('chosen')
        b.classList.add('chosen')
        redraw()
      }),
  )
  $('#filterServer').onchange = redraw
  $('#filterModels').oninput = redraw
  click('#ok', settings)
  redraw()
  $('#filterModels').focus()
}

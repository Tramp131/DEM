'use strict'

const demRoles = (() => {
  const defaultId = 'dem'
  const identity =
    'Ты DEM, личный помощник. Отвечай на языке пользователя. Объясняй конкретно и кратко. Отделяй проверенные факты от предположений.'
  const builtins = [
    {
      id: defaultId,
      name: 'Помощник',
      description: 'Вопросы и повседневные задачи',
      prompt: '',
    },
    {
      id: 'code',
      name: 'Разработчик',
      description: 'Код, диагностика и проверки',
      prompt:
        'В этой беседе работай как инженер-программист. Изучи релевантные файлы, предложи минимальные изменения и проверку. Не выдумывай результаты тестирования.',
    },
    {
      id: 'editor',
      name: 'Редактор',
      description: 'Смысл, структура и стиль текста',
      prompt:
        'В этой беседе работай как редактор. Сохраняй смысл и факты оригинала. Пиши ясно и естественно.',
    },
    {
      id: 'analyst',
      name: 'Аналитик',
      description: 'Данные и обоснованные выводы',
      prompt:
        'В этой беседе работай как аналитик. Уточняй определения и проверяй расчёты. Обосновывай выводы данными, указывай допущения и ограничения.',
    },
    {
      id: 'planner',
      name: 'Планировщик',
      description: 'Планы, приоритеты и зависимости',
      prompt:
        'В этой беседе помогай планировать. Разбивай цель на конкретные шаги, учитывай зависимости и ограничения, явно проговаривай приоритеты.',
    },
    {
      id: 'tutor',
      name: 'Наставник',
      description: 'Объяснения и практика',
      prompt:
        'В этой беседе помогай учиться. Подбирай глубину под опыт пользователя. Объясняй на примерах, предлагай небольшие упражнения, если это уместно.',
    },
  ]

  const all = (state) => [...builtins, ...state.customRoles]
  const resolve = (state, id) =>
    all(state).find((role) => role.id === id) || builtins[0]
  const system = (role) =>
    role.prompt
      ? identity + '\n\n' + role.prompt + '\nВ разговоре представляйся как DEM.'
      : identity

  function migrate(state) {
    if (Array.isArray(state.customRoles)) return false

    state.customRoles = (state.agents || []).map(({ id, name, prompt }) => ({
      id,
      name,
      description: 'Сохранённые инструкции',
      prompt,
    }))
    const rolesByName = new Map(all(state).map((role) => [role.name, role]))
    rolesByName.set('DEM', builtins[0])

    state.draftRoleId = resolve(state, state.agentId).id
    for (const chat of state.chats) {
      let lastRoleId = defaultId
      for (const message of chat.messages) {
        if (message.role !== 'assistant') continue
        const role = rolesByName.get(message.name)
        if (role) lastRoleId = role.id
        message.roleName = role?.name || message.name || builtins[0].name
        message.name = 'DEM'
      }
      chat.roleId = lastRoleId
    }

    delete state.agents
    delete state.agentId
    return true
  }

  return { all, defaultId, migrate, resolve, system }
})()

if (typeof module !== 'undefined') module.exports = demRoles

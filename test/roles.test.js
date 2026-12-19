'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const roles = require('../roles')

test('legacy agent settings migrate to roles for individual chats', () => {
  const state = {
    agentId: 'legacy',
    agents: [
      { id: 'legacy', name: 'Исследователь', prompt: 'Сверяй источники.' },
    ],
    current: 'code-chat',
    memory: 'Запомни настройки.',
    chats: [
      {
        id: 'code-chat',
        route: 'ollama|http://localhost:11434',
        messages: [
          { role: 'user', text: 'Привет' },
          { role: 'assistant', name: 'DEM', text: 'Привет' },
          {
            role: 'assistant',
            name: 'Разработчик',
            model: 'model',
            text: 'Код',
          },
        ],
      },
      {
        id: 'research-chat',
        messages: [{ role: 'assistant', name: 'Исследователь', text: 'Отчёт' }],
      },
      {
        id: 'old-chat',
        messages: [
          { role: 'assistant', name: 'Удалённый агент', text: 'Ответ' },
        ],
      },
    ],
  }

  assert.equal(roles.migrate(state), true)
  assert.equal(state.current, 'code-chat')
  assert.equal(state.memory, 'Запомни настройки.')
  assert.equal(state.draftRoleId, 'legacy')
  assert.equal(state.agentId, undefined)
  assert.equal(state.agents, undefined)
  assert.deepEqual(
    state.chats.map((chat) => chat.roleId),
    ['code', 'legacy', 'dem'],
  )
  assert.equal(state.chats[0].route, 'ollama|http://localhost:11434')
  assert.deepEqual(state.chats[0].messages[0], { role: 'user', text: 'Привет' })
  assert.deepEqual(state.chats[0].messages[2], {
    role: 'assistant',
    name: 'DEM',
    model: 'model',
    text: 'Код',
    roleName: 'Разработчик',
  })
  assert.equal(state.chats[0].messages[1].roleName, 'Помощник')
  assert.equal(state.chats[2].messages[0].roleName, 'Удалённый агент')
  assert.equal(roles.resolve(state, 'legacy').prompt, 'Сверяй источники.')

  const roundTrip = JSON.parse(JSON.stringify(state))
  assert.equal(roles.migrate(roundTrip), false)
  assert.deepEqual(roundTrip, state)
})

test('role instructions retain the DEM identity', () => {
  const state = { customRoles: [] }
  const defaultRole = roles.resolve(state, 'missing-role')
  assert.equal(defaultRole.id, 'dem')
  assert.match(roles.system(defaultRole), /^Ты DEM,/)
  assert.match(
    roles.system(roles.resolve(state, 'code')),
    /инженер-программист/,
  )
  assert.match(
    roles.system(roles.resolve(state, 'analyst')),
    /работай как аналитик/,
  )
  assert.match(
    roles.system(roles.resolve(state, 'planner')),
    /помогай планировать/,
  )
  assert.match(roles.system(roles.resolve(state, 'tutor')), /помогай учиться/)
  assert.equal(
    new Set(roles.all(state).map((role) => role.id)).size,
    roles.all(state).length,
  )
})

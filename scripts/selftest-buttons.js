import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { VK } from 'vk-io'
import { scheduleListRefresh } from '../src/services/listRefreshDebounce.js'
import { createEventStore } from '../src/store/eventStore.js'
import { sendCallbackAnswer } from '../src/vk/callbackAnswer.js'
import { installLongPollHealth } from '../src/services/longPollHealth.js'
import { handleEventButton } from '../src/handlers/callbacks/handleEventButton.js'
import { initializeFootballSiteMode } from '../src/services/footballApi.js'

test('long poll monitor follows group transport and retires a stalled connection', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const vk = new VK({ token: 'test' })
  const initial = vk.updates.pollingTransport
  const transportPrototype = Object.getPrototypeOf(initial)
  t.mock.method(transportPrototype, 'startFetchLoop', async () => {})
  let finishFetch
  t.mock.method(transportPrototype, 'fetchUpdates', () =>
    new Promise(resolve => { finishFetch = resolve }),
  )
  t.mock.method(vk.api, 'callWithRequest', async ({ method }) => {
    if (method === 'groups.getById') return { groups: [{ id: 42 }] }
    assert.equal(method, 'groups.getLongPollServer')
    return { server: 'https://example.invalid/', key: 'test', ts: 10 }
  })
  let delivered = 0
  t.mock.method(vk.updates, 'handleWebhookUpdate', () => { delivered += 1 })

  const health = installLongPollHealth(vk)
  await vk.updates.start()
  const first = vk.updates.pollingTransport
  assert.notEqual(first, initial)
  assert.equal(health.connects, 1)

  const response = first.fetchUpdates()
  t.mock.timers.tick(10_000)
  finishFetch()
  await response
  assert.equal(health.lastResponseAt, Date.now())

  first.ts = 19
  const staleResponse = first.fetchUpdates()
  t.mock.timers.tick(140_000)
  await setImmediate()
  const replacement = vk.updates.pollingTransport
  assert.notEqual(replacement, first)
  assert.equal(replacement.ts, 19)
  assert.equal(first.started, false)
  assert.equal(replacement.started, true)
  assert.equal(health.connects, 2)

  t.mock.timers.tick(5_000)
  finishFetch()
  await staleResponse
  assert.ok(health.lastResponseAt < Date.now())
  first.pollingHandler({})
  replacement.pollingHandler({})
  assert.equal(delivered, 1)
})

test('button answers keep click order ahead of pending notifications', async () => {
  const vk = new VK({ token: 'test', apiLimit: 1000 })
  const sent = []
  const enqueue = vk.api.callWithRequest.bind(vk.api)
  vk.api.callWithRequest = request => {
    request.make = async () => {
      sent.push(request.params.event_id ?? request.params.random_id)
      return { response: 1 }
    }
    return enqueue(request)
  }
  const notifications = Array.from({ length: 90 }, (_, i) => vk.api.messages.send({ random_id: i + 1 }))
  const answers = ['first', 'second'].map(eventId => sendCallbackAnswer(vk, { eventId, peerId: 1, userId: 2 }))
  await Promise.all([...notifications, ...answers])
  assert.deepEqual(sent, ['first', 'second', ...notifications.map((_, i) => i + 1)])
})

test('joining and leaving reach the site and update the list while VK confirmations are pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalEnv = process.env
  process.env = { ...originalEnv, FOOTBALL_API_URL: 'https://example.invalid', FOOTBALL_TOKEN: 'test', VK_ADMIN_IDS: '' }
  t.after(() => { process.env = originalEnv })

  const siteUpdates = []
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    if (method === 'POST') siteUpdates.push(new URL(url).pathname)
    return Response.json({ ok: true })
  })
  assert.equal(await initializeFootballSiteMode(), true)

  const store = createEventStore()
  const event = store.createEvent({ peerId: 1, date: '19.11.2026', time: '19:00', place: 'tr', teamSlots: ['A'] })
  event.listMessageId = 1
  const confirmations = []
  const renders = []
  const vk = { api: {
    messages: {
      sendMessageEventAnswer: () => new Promise(resolve => confirmations.push(resolve)),
      send: async () => null,
      edit: async ({ message }) => { renders.push(message) },
    },
    users: { get: async () => [{ id: 2, first_name: 'Test', last_name: 'Player' }] },
  } }
  const click = cmd => handleEventButton({
    vk, store, ctx: { eventId: cmd, peerId: 1, userId: 2, eventPayload: { cmd, event_id: event.id, team: 'A' } },
  })

  const join = click('join')
  await setImmediate()
  assert.deepEqual(siteUpdates, ['/api/vk/join'])
  assert.equal(confirmations.length, 1)
  await join
  t.mock.timers.tick(800)
  await setImmediate()
  assert.match(renders[0], /Test Player/)

  const leave = click('leave')
  await setImmediate()
  assert.deepEqual(siteUpdates, ['/api/vk/join', '/api/vk/leave'])
  assert.equal(confirmations.length, 2)
  await leave
  t.mock.timers.tick(800)
  await setImmediate()
  assert.doesNotMatch(renders[1], /Test Player/)
  assert.equal(event.participants.has(2), false)
  confirmations.forEach(resolve => resolve(1))
})

test('payment button sends a confirmation before starting the private message', async () => {
  const store = createEventStore()
  const event = store.createEvent({ peerId: 1, date: '19.11.2026', time: '19:00', place: 'tr' })
  const calls = []
  let finishMessage
  const vk = { api: { messages: {
    sendMessageEventAnswer: async params => { calls.push(['confirm', params.event_data]); return 1 },
    send: () => new Promise(resolve => { calls.push(['message']); finishMessage = resolve }),
  } } }

  const handling = handleEventButton({
    vk, store,
    ctx: { eventId: 'payment', peerId: 1, userId: 2, eventPayload: { cmd: 'payment_info', event_id: event.id } },
  })
  await setImmediate()
  assert.deepEqual(calls.map(([method]) => method), ['confirm', 'message'])
  assert.equal(JSON.parse(calls[0][1]).type, 'show_snackbar')
  finishMessage(1)
  await handling
})

test('clicks share a refresh window and edits never overlap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = createEventStore()
  const event = store.createEvent({ peerId: 1, date: '19.11.2026', time: '19:00', place: 'tr', teamSlots: ['A', 'B'] })
  event.listMessageId = 1
  let edits = 0
  let finishEdit
  const edit = () => {
    edits++
    return new Promise(resolve => { finishEdit = resolve })
  }
  const vk = { api: { messages: { edit } } }
  const click = () => scheduleListRefresh({ vk, store, context: { peerId: 1 }, event, userId: 2 })
  click()
  t.mock.timers.tick(600)
  click()
  t.mock.timers.tick(200)
  await setImmediate()
  assert.equal(edits, 1)
  click()
  t.mock.timers.tick(900)
  click()
  assert.equal(edits, 1)
  finishEdit()
  await setImmediate()
  t.mock.timers.tick(800)
  await setImmediate()
  assert.equal(edits, 2)
  finishEdit()
  await setImmediate()
})

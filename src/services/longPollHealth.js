import { logError, logEvent } from '../utils/botLog.js'

const LONG_POLL_SILENCE_MS = 2 * 60 * 1000
const CHECK_EVERY_MS = 30 * 1000

export function installLongPollHealth(vk, opts = {}) {
  const updates = vk.updates
  const state = { lastResponseAt: Date.now(), connects: 0 }
  if (!updates?.pollingTransport || typeof updates.startPolling !== 'function') {
    logEvent('longpoll', 'не удалось подключить контроль long-poll (другая версия vk-io?)')
    return state
  }

  let monitoredTransport
  const startPolling = updates.startPolling.bind(updates)
  updates.startPolling = () => {
    const transport = updates.pollingTransport
    if (monitoredTransport !== transport) {
      monitoredTransport = transport
      const fetchUpdates = transport.fetchUpdates.bind(transport)
      const start = transport.start.bind(transport)

      transport.fetchUpdates = async () => {
        const result = await fetchUpdates()
        if (updates.pollingTransport === transport) state.lastResponseAt = Date.now()
        return result
      }
      transport.start = async () => {
        const result = await start()
        if (updates.pollingTransport === transport) {
          state.lastResponseAt = Date.now()
          state.connects += 1
          if (state.connects > 1) {
            logEvent('longpoll', 'переподключение к ВК', { connects: state.connects })
          }
        }
        return result
      }
    }

    return startPolling()
  }

  let restarting = false
  const timer = setInterval(async () => {
    if (restarting || state.connects === 0) return
    const idleMs = Date.now() - state.lastResponseAt
    if (idleMs < LONG_POLL_SILENCE_MS) return
    restarting = true
    logEvent('longpoll', 'ВК не отвечает на опрос — переподключаемся', { idleMs })
    Promise.resolve()
      .then(() => opts.onStuck?.(idleMs))
      .catch(err => logError('longpoll/onStuck', err))

    try {
      const staleTransport = updates.pollingTransport
      await updates.stop()
      staleTransport.subscribe(() => {})
      const transport = new staleTransport.constructor({ ...updates.options, api: vk.api })
      transport.ts = staleTransport.ts
      updates.pollingTransport = transport
      await updates.start()
    } catch (err) {
      logError('longpoll/restart', err)
    } finally {
      restarting = false
    }
  }, CHECK_EVERY_MS)
  timer.unref()
  return state
}

import { logError, logWarn } from '../utils/botLog.js'
import {
  fetchFootballSiteRosterSnapshot,
  ackVkStartRequest,
  registerVkListLinkOnFootballSite,
  isFootballSiteEnabled,
} from './footballApi.js'
import { startSiteRosterPoll, processCloseVkListRequestIfNeeded } from './siteRosterPoll.js'
import { publishNewList } from '../handlers/commands/context.js'
import {
  parseDatedProfTrCommand,
  parsePresetStartCommand,
  parseStartCommand,
  parseTestStartCommand,
} from '../parsers/startCommand.js'
import { isVkTournamentTrListEvent, vkLinkEventTeamSlotsPayload } from '../utils/vkTournamentListEvent.js'

const DEFAULT_INTERVAL_MS = 10_000

/** @type {ReturnType<typeof setInterval> | null} */
let timerId = null
let tickInFlight = false

function resolveStartCommand(commandText) {
  const text = String(commandText || '').trim()
  if (!text) return null
  return (
    parseTestStartCommand(text)
    ?? parsePresetStartCommand(text)
    ?? parseDatedProfTrCommand(text)
    ?? parseStartCommand(text)
  )
}

/**
 * Поллинг «запросов на старт» с сайта.
 * Нужен, чтобы админ мог создать список в ВК из веб-админки без ручной команды в чате.
 */
export function startSiteStartRequestPoll(vk, store, intervalMs = DEFAULT_INTERVAL_MS) {
  if (timerId != null) return

  const run = () => {
    if (tickInFlight) return
    tickInFlight = true
    runTick(vk, store)
      .catch((err) => logError('siteStartRequestPoll/tick', err))
      .finally(() => {
        tickInFlight = false
      })
  }

  run()
  timerId = setInterval(run, intervalMs)
}

async function runTick(vk, store) {
  const snap = await fetchFootballSiteRosterSnapshot()
  if (!snap) return

  if (await processCloseVkListRequestIfNeeded(vk, store, snap)) {
    return
  }

  const req = snap.startVkRequested
  if (!req || typeof req.commandText !== 'string' || !req.commandText.trim()) return

  const peerFromReq = Number(req.peerId)
  const peerId =
    Number.isFinite(peerFromReq) && peerFromReq !== 0
      ? Math.trunc(peerFromReq)
      : snap.linked === true && typeof snap.peerId === 'number'
        ? snap.peerId
        : null

  if (peerId == null || !Number.isFinite(peerId) || peerId === 0) {
    logWarn(
      'siteStartRequestPoll/noPeer',
      'Сайт запросил старт списка в ВК, но нет peer_id (ни в запросе, ни в привязке).',
    )
    await ackVkStartRequest().catch((err) => logError('siteStartRequestPoll/ackNoPeer', err))
    return
  }

  const startCmd = resolveStartCommand(req.commandText)
  if (!startCmd) {
    logWarn('siteStartRequestPoll/badCommand', 'Сайт запросил старт, но команда не распознана', {
      commandText: req.commandText,
    })
    await ackVkStartRequest().catch((err) => logError('siteStartRequestPoll/ackBadCommand', err))
    return
  }

  const lastId = store.getLastEventId(peerId)
  if (lastId && store.getEvent(lastId)) {
    logWarn('siteStartRequestPoll/alreadyStarted', 'В этой беседе уже открыт список — закройте его (e! в ВК) и повторите.', {
      peerId,
    })
    await ackVkStartRequest().catch((err) => logError('siteStartRequestPoll/ackAlreadyStarted', err))
    return
  }

  // Создаём новое событие в памяти бота и публикуем список в чат.
  // createdBy: 0 — это «системный» старт из сайта.
  const event = store.createEvent({
    peerId,
    senderId: 0,
    date: startCmd.date,
    time: startCmd.time,
    place: startCmd.place,
    teamSlots: startCmd.teamSlots,
    // Сумма участия, введённая на сайте в форме «Создать матч».
    sum: req.sum,
    // Площадка турнира (Красное Знамя / Профилакторий), выбранная на сайте.
    venue: req.venue,
  })

  try {
    await publishNewList({ vk, store, context: { peerId }, event })
    const linkOk = await registerVkListLinkOnFootballSite({
      peerId,
      gameEventId: event.id,
      maxPlayers: event.maxPlayers,
      teamSlots: vkLinkEventTeamSlotsPayload(event),
      vkListTournament: isVkTournamentTrListEvent(event),
    })
    if (linkOk && isFootballSiteEnabled()) {
      startSiteRosterPoll(vk, store)
    }
  } catch (err) {
    logError('siteStartRequestPoll/start', err, { peerId })
    // Даже если публикация не удалась — сбрасываем запрос, чтобы не зациклиться.
    await ackVkStartRequest().catch((e) => logError('siteStartRequestPoll/ackAfterError', e))
    return
  }

  await ackVkStartRequest().catch((err) => logError('siteStartRequestPoll/ackOk', err))
}


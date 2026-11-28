import { logError, logEvent } from '../../utils/botLog.js'
import { sendCallbackAnswer, vkShowSnackbarEventData } from '../../vk/callbackAnswer.js'
import { sendEphemeralPeer } from '../../vk/sendEphemeralPeer.js'
import { joinEvent, leaveEvent } from '../../services/roster.js'
import { normalizeButtonPayload } from './normalizeButtonPayload.js'
import { scheduleListRefresh } from '../../services/listRefreshDebounce.js'
import {
  notifyPromotedToMain,
  notifyAdminsPlayerJoined,
  notifyAdminsPlayerLeft,
  notifyAdminsJoinBlocked,
} from '../../services/dmNotifications.js'
import { syncFootballAfterJoin } from '../../services/footballRosterSync.js'
import { removePlayerFromFootballSite, setPlayerTeamOnFootballSite, isFootballSiteEnabled } from '../../services/footballApi.js'
import { sendPrivateMessage } from '../../vk/sendPrivateMessage.js'
import { resolveEventSum } from '../../format/eventSum.js'

const PAYMENT_INFO_TEXT =
  '💳 Сбербанк (Павел С.):\n89166986185\n\n❗ В комментарии укажи свой ник из списка'



export async function handleEventButton({ vk, store, ctx }) {
  const startedAt = Date.now()
  const payload = normalizeButtonPayload(ctx.eventPayload)
  const action = ['join', 'leave', 'payment_info'].includes(payload?.cmd) ? payload.cmd : 'unknown'
  logEvent('button/received', action)

  const answer = (text) => {
    const opts = text ? { eventData: vkShowSnackbarEventData(text) } : {}
    void sendCallbackAnswer(vk, ctx, opts).catch(err => logError('handleEventButton/answer', err))
  }

  if (action === 'unknown') {
    answer()
    return
  }
  let userNoticeText = null

  const event = store.getEvent(payload.gameEventId)
  if (!event) {
    // Список закрыт или потерян — молчать нельзя: человек жмёт и не понимает, почему ничего не происходит.
    answer('⚠️ Этот список больше не активен — попроси админа создать новый')
    return
  }

  if (payload.cmd === 'payment_info') {
    const sum = resolveEventSum(event)
    const sumPart = sum != null ? ` · ${sum} ₽` : ''
    const base = `💳 Сбербанк: 89166986185 (Павел С.)${sumPart}`

    answer(`${base} — скопировать телефон можно в списке`)
    let chatHint = null
    try {
      await sendPrivateMessage(vk, ctx.userId, PAYMENT_INFO_TEXT, { throwOnError: true })
    } catch (err) {
      const code = Number(err?.code ?? err?.errorCode ?? err?.error_code)
      if (code === 902) {
        // Пользователь заблокировал сообщения от группы.
        chatHint =
          `👤 Только для тебя (сообщение исчезнет):\n\n` +
          `Ты заблокировал сообщения от нашей группы, поэтому номер не может прийти в личку.\n\n` +
          `Как исправить:\n` +
          `1. Открой страницу группы — vk.com/rmsfootball\n` +
          `2. Нажми кнопку «Написать сообщение»\n` +
          `3. Появится кнопка «Разблокировать» — нажми её\n` +
          `4. Вернись в чат и нажми «💳 Номер для оплаты» снова\n\n` +
          `Номер придёт в личку.`
      } else if (code === 900 || code === 901) {
        // Пользователь ни разу не писал боту — нет разрешения на ЛС.
        chatHint =
          `👤 Только для тебя (сообщение исчезнет):\n\n` +
          `Чтобы получать сообщения от бота в личку, нужно один раз написать ему:\n\n` +
          `1. Открой страницу группы — vk.com/rmsfootball\n` +
          `2. Нажми кнопку «Написать сообщение»\n` +
          `3. Напиши любое слово, например: Привет\n` +
          `4. Вернись в чат и нажми «💳 Номер для оплаты» снова\n\n` +
          `Номер придёт в личку.`
      }
    }

    // Временное сообщение в чат с инструкцией — автоудаляется через 20 секунд.
    if (chatHint) {
      try {
        await sendEphemeralPeer(vk, ctx.peerId, chatHint, 20000)
      } catch {
        // Не критично — снэкбар уже показан.
      }
    }
    return
  }

  // Турнир уже начался: записаться и выйти нельзя (кнопки убраны, но могли нажать на старом сообщении).
  if ((payload.cmd === 'join' || payload.cmd === 'leave') && event.registrationClosed === true) {
    answer('⛔ Запись закрыта — турнир уже начался')
    scheduleListRefresh({ vk, store, context: ctx, event, userId: ctx.userId })
    return
  }

  if (payload.cmd === 'join') {
    const res = joinEvent(event, ctx.userId, { team: payload.team })

    if (res?.switched) {
      // Игрок уже был в списке и нажал кнопку ДРУГОЙ команды — перевели его туда.
      userNoticeText = res.status === 'queue'
        ? `🔄 «${res.team}» заполнена — вы в очереди`
        : `🔄 Вы перешли в «${res.team}»`
      answer(userNoticeText)

      // Освободилось место в прежней команде — мог подняться игрок из её очереди.
      if (res.promoted?.length) {
        notifyPromotedToMain(vk, res.promoted).catch((err) =>
          logError('handleEventButton/switchPromoted', err),
        )
      }
      // Синхронизируем смену команды на сайте (как mvteam) — вне «дедлайна» кнопки.
      if (isFootballSiteEnabled()) {
        setPlayerTeamOnFootballSite({ vkUserId: ctx.userId, team: res.team })
          .catch((err) => logError('handleEventButton/switchTeam', err, { userId: ctx.userId }))
      }
    } else {
      if (res?.status === 'noop') {
        userNoticeText = event.participants.has(ctx.userId)
          ? 'Вы уже в основном составе.'
          : 'Вы уже в очереди.'
      } else if (res?.status === 'main') {
        userNoticeText = '✅ Вы записаны!'
      } else if (res?.status === 'queue') {
        userNoticeText = '📢 Вы записаны в очередь.'
      }
      answer(userNoticeText)
      const rolledBack = await syncFootballAfterJoin(vk, ctx.userId, res, {
        event,
        team: payload.team,
      })

      if ((res?.status === 'main' || res?.status === 'queue') && !rolledBack) {
        // ЛС админам — вне критического пути нажатия (fire-and-forget): лишние сообщения
        // не задерживают ответ кнопки и не упираются в rate-limit VK при пиковой записи.
        notifyAdminsPlayerJoined(vk, {
          userId: ctx.userId,
          rosterStatus: res.status,
          team: payload.team,
        }).catch((err) => logError('handleEventButton/notifyJoined', err, { userId: ctx.userId }))
      }
      if ((res?.status === 'main' || res?.status === 'queue') && rolledBack) {
        // Сайт в live — join откатили: корректируем подсказку (уйдёт в ЛС) и зовём админов.
        userNoticeText = '⚠️ Идёт live-матч, запись в турнир на сайте закрыта.'
        notifyAdminsJoinBlocked(vk, {
          userId: ctx.userId,
          team: payload.team,
        }).catch((err) => logError('handleEventButton/notifyBlocked', err, { userId: ctx.userId }))
      }
    }
  } else if (payload.cmd === 'leave') {
    const uid = ctx.userId
    const inRoster = event.participants.has(uid) || event.queue.has(uid)
    if (!inRoster) {
      userNoticeText = 'Вас нет в списке записи.'
      answer(userNoticeText)
    } else {
      answer()

      const apiRes = await removePlayerFromFootballSite({ vkUserId: uid })
      if (apiRes?.tournamentLive) {
        userNoticeText = '⚠️ Идёт live-матч, выход из турнира на сайте закрыт.'
      } else {
        const res = leaveEvent(event, uid)
        if (res?.promoted?.length) {
          // Подъём из очереди уведомляем вне критического пути (fire-and-forget).
          notifyPromotedToMain(vk, res.promoted).catch((err) =>
            logError('handleEventButton/notifyPromoted', err),
          )
        }
        // ЛС админам — fire-and-forget: не задерживает ответ кнопки «Выйти».
        notifyAdminsPlayerLeft(vk, {
          userId: uid,
          source: 'leave_button',
          leftFrom: res.leftFrom,
        }).catch((err) => logError('handleEventButton/notifyLeft', err, { userId: uid }))
      }
    }
  }

  // Одна строка на нажатие «Играть» / «Выйти»: кто, что нажал и чем кончилось (для разбора по логам).
  if (payload.cmd === 'join' || payload.cmd === 'leave') {
    logEvent('button', payload.cmd, {
      userId: ctx.userId,
      team: payload.team ?? null,
      notice: userNoticeText,
      inMain: event.participants.has(ctx.userId),
      inQueue: event.queue.has(ctx.userId),
      elapsedMs: Date.now() - startedAt,
    })
  }

  // conversation_message_id — ID сообщения, к которому прикреплена кнопка.
  const cmid = ctx.conversationMessageId ?? ctx.payload?.conversation_message_id ?? ctx.payload?.cmid ?? null
  if (cmid != null && typeof cmid === 'number' && cmid > 0) {
    event.listConversationMessageId = cmid
  }

  // Список обновляется в фоне с дебаунсом — несколько одновременных нажатий
  // превращаются в один messages.edit, что устраняет rate-limit VK.
  scheduleListRefresh({ vk, store, context: ctx, event, userId: ctx.userId })

  // Дубль подсказки в ЛС «пользователь ↔ сообщество»: на телефонах snackbar часто не виден.
  if (userNoticeText) {
    await sendEphemeralPeer(vk, ctx.userId, userNoticeText, 5000)
  }
}

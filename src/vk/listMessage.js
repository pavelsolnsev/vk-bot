import { resolveGroupIdForApi } from './groupId.js'
import { stripDuplicateListBlocks } from '../format/stripDuplicateListBlocks.js'
import { logError } from '../utils/botLog.js'

const randomSendId = () => Math.floor(Math.random() * 10000) * Date.now()

/**
 * Закрепить сообщение со списком в беседе (один раз, при создании).
 * Закрепление НЕ убирает inline-клавиатуру с самого сообщения — в плашке закрепа
 * сверху ВК просто не рисует кнопки (это её обычное поведение), а в ленте всё на месте.
 * Best-effort: если у сообщества нет прав закреплять в этой беседе — тихо логируем и идём дальше.
 */
export async function pinListMessage(vk, { peerId, event }) {
  const groupId = resolveGroupIdForApi(vk)
  const params = { peer_id: peerId }

  const cmid = event.listConversationMessageId
  const mid = event.listMessageId
  if (cmid != null && cmid > 0) {
    params.conversation_message_id = cmid
  } else if (mid != null && mid > 0) {
    params.message_id = mid
  } else {
    return
  }
  if (groupId != null) {
    params.group_id = groupId
  }

  await vk.api.messages.pin(params)
  event.listPinned = true
}

/** Best-effort обёртка: ошибка закрепления (нет прав, rate-limit) не должна ломать создание списка. */
async function tryPinListMessageAfterSend(vk, peerId, event) {
  try {
    await pinListMessage(vk, { peerId, event })
  } catch (err) {
    logError('listMessage/pin', err, { peerId, listConversationMessageId: event.listConversationMessageId })
  }
}

/**
 * Первое сообщение со списком.
 * Шлём через API с явным peer_id, сохраняем conversation_message_id и message_id.
 */
export async function sendListMessage(vk, context, event, { text, keyboard }) {
  const groupId = resolveGroupIdForApi(vk)
  const params = {
    message: stripDuplicateListBlocks(text),
    random_id: randomSendId(),
    keyboard: keyboard.toString(),
    /** без превью по ссылкам (иначе ВК рисует карточку сообщества на vk.com/...) */
    dont_parse_links: 1,
  }
  if (groupId != null) {
    params.group_id = groupId
    // Для запросов "от имени сообщества" (group_id) VK возвращает расширенный ответ
    // только при использовании peer_ids (см. поведение vk-io MessageContext.send).
    params.peer_ids = context.peerId
  } else {
    params.peer_id = context.peerId
  }

  const raw = await vk.api.messages.send(params)
  const item = Array.isArray(raw) ? raw[0] : raw
  if (item?.error) {
    const { code, description } = item.error
    throw new Error(`VK messages.send (${code}): ${description || 'не удалось отправить список'}`)
  }

  const cmid = item?.conversation_message_id
  const mid = typeof item === 'number' ? item : item?.message_id
  event.listConversationMessageId = typeof cmid === 'number' && cmid > 0 ? cmid : null
  event.listMessageId = typeof mid === 'number' && mid > 0 ? mid : null
  if (event.listConversationMessageId === null && event.listMessageId === null) {
    throw new Error('VK messages.send не вернул ID сообщения со списком')
  }
  await tryPinListMessageAfterSend(vk, context.peerId, event)
}

/**
 * Редактировать сообщение со списком — используем conversation_message_id если есть, иначе message_id.
 */
export async function editListMessage(vk, { peerId, event, text, keyboard }) {
  const groupId = resolveGroupIdForApi(vk)
  const params = {
    peer_id: peerId,
    message: stripDuplicateListBlocks(text),
    keyboard: keyboard.toString(),
    dont_parse_links: 1,
  }

  if (event.listConversationMessageId != null) {
    params.conversation_message_id = event.listConversationMessageId
  } else if (event.listMessageId != null) {
    params.message_id = event.listMessageId
  } else {
    throw new Error('no message id to edit')
  }

  if (groupId != null) {
    params.group_id = groupId
  }

  await vk.api.messages.edit(params)
}

/**
 * Одно «главное» сообщение: первый раз send, далее только edit.
 * Если edit падает — логируем и пробрасываем ошибку: вызывающий код покажет игроку snackbar.
 */
export async function syncEventListMessage({ vk, context, event, text, keyboard }) {
  const hasId = event.listConversationMessageId != null || event.listMessageId != null

  if (!hasId) {
    await sendListMessage(vk, context, event, { text, keyboard })
    event.lastListRenderAt = Date.now()
    return
  }

  try {
    await editListMessage(vk, { peerId: event.peerId, event, text, keyboard })
    // Когда список последний раз успешно перерисован — по этому времени сторож кнопок делает плановую перерисовку.
    event.lastListRenderAt = Date.now()
  } catch (err) {
    // Сообщение недоступно для редактирования (удалено, rate-limit, ошибка API).
    // Логируем и пробрасываем ошибку выше — вызывающий код покажет игроку snackbar.
    logError('syncEventListMessage/edit', err, {
      peerId: event.peerId,
      listConversationMessageId: event.listConversationMessageId,
      listMessageId: event.listMessageId,
    })
    throw err
  }
}

/**
 * Удалить сообщение со списком (если оно было отправлено).
 */
export async function deleteListMessage(vk, { peerId, event }) {
  const groupId = resolveGroupIdForApi(vk)
  const params = {
    peer_id: peerId,
    delete_for_all: 1,
  }

  const cmid = event.listConversationMessageId
  const mid = event.listMessageId

  if (cmid != null && cmid > 0) {
    // Для messages.delete в беседах используется параметр `cmids`
    params.cmids = [cmid]
  } else if (mid != null && mid > 0) {
    params.message_ids = [mid]
  } else {
    // Нет валидного идентификатора сообщения — удалять нечего
    return
  }

  if (groupId != null) {
    params.group_id = groupId
  }

  await vk.api.messages.delete(params)
}

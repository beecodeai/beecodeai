import type { TaskSearchItem } from '@/lib/schemas/search-api'
import type { TaskEvent } from '@/lib/schemas/task-events'
import type { TaskDisplayItem } from './task-display-items'

/**
 * 任务对话页的定位锚点。
 *
 * 用查询参数而不是路由 state：刷新、复制链接、返回都能复现同一个位置。
 * - event:<事件 id>        跳到那条评论/事件（reaction 落到被审评论）
 * - attachment:<附件 id>   跳到正文引用该附件的那条评论
 * - start                  跳到任务开头（第一条展示项，通常是任务描述）
 */
export type TaskFocus =
  | { kind: 'event'; eventId: number }
  | { kind: 'attachment'; attachmentId: number }
  | { kind: 'start' }

const POSITIVE_INT = /^[1-9]\d*$/

export function parseTaskFocus(value: string | null | undefined): TaskFocus | null {
  if (!value) return null
  if (value === 'start') return { kind: 'start' }
  const separator = value.indexOf(':')
  if (separator < 0) return null
  const kind = value.slice(0, separator)
  const rawId = value.slice(separator + 1)
  if ((kind !== 'event' && kind !== 'attachment') || !POSITIVE_INT.test(rawId)) return null
  const id = Number(rawId)
  if (!Number.isSafeInteger(id)) return null
  return kind === 'event'
    ? { kind: 'event', eventId: id }
    : { kind: 'attachment', attachmentId: id }
}

function contentOf(item: TaskDisplayItem): string {
  return 'content' in item && typeof item.content === 'string' ? item.content : ''
}

/**
 * 把锚点解析成展示项下标；解析不到返回 null，调用方保持原来的「进任务到底部」。
 *
 * reaction 不占时间线：目标事件是 reaction 时落到它指向的被审评论。
 */
export function resolveTaskFocusIndex(
  focus: TaskFocus,
  items: TaskDisplayItem[],
  events: TaskEvent[],
): number | null {
  if (focus.kind === 'start') return items.length > 0 ? 0 : null

  if (focus.kind === 'event') {
    const direct = items.findIndex((item) => item.id === focus.eventId)
    if (direct >= 0) return direct
    const reaction = events.find((event) => event.id === focus.eventId && event.type === 'reaction')
    if (reaction?.type !== 'reaction' || reaction.reactionToEventId === undefined) return null
    const target = items.findIndex((item) => item.id === reaction.reactionToEventId)
    return target >= 0 ? target : null
  }

  // mention ref 一定带扩展名（<id>.md / .png）；用 (?!\d) 防止 2 命中 20。
  const pattern = new RegExp(`mention://attachment/${focus.attachmentId}(?:\\.|(?!\\d))`)
  const index = items.findIndex((item) => pattern.test(contentOf(item)))
  return index >= 0 ? index : null
}

export function taskFocusHref(taskId: number, focus: TaskFocus): string {
  const value =
    focus.kind === 'start'
      ? 'start'
      : focus.kind === 'event'
        ? `event:${focus.eventId}`
        : `attachment:${focus.attachmentId}`
  return `/home/tasks/${taskId}?focus=${value}`
}

/** 搜索结果卡片点击后的地址：搜索侧 matchTarget 是「命中文档」，这里映射成展示锚点。 */
export function searchItemHref(item: TaskSearchItem): string {
  const { matchTarget } = item
  if (matchTarget.kind === 'event') {
    return taskFocusHref(item.task.id, { kind: 'event', eventId: matchTarget.eventId })
  }
  if (matchTarget.kind === 'attachment') {
    return taskFocusHref(item.task.id, {
      kind: 'attachment',
      attachmentId: matchTarget.attachmentId,
    })
  }
  return taskFocusHref(item.task.id, { kind: 'start' })
}

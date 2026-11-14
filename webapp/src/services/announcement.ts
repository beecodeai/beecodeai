import { useSyncExternalStore } from 'react'

const READ_KEY = 'beecodeai.announcement.read-id'
const listeners = new Set<() => void>()
let readId = readStoredReadId()

function readStoredReadId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(READ_KEY)
  } catch {
    return null
  }
}

function emit() {
  for (const listener of listeners) listener()
}

export function markAnnouncementRead(id: string) {
  readId = id
  try {
    window.localStorage.setItem(READ_KEY, id)
  } catch {
    // 存储不可用时仍保留本次会话的已读状态。
  }
  emit()
}

export function useAnnouncementReadId(): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => readId,
    () => readId,
  )
}

/** endsAt 缺失/非法视为不过期；过期公告在渲染时过滤，不做定时器。 */
export function isAnnouncementActive(
  announcement: { endsAt?: string | null } | null | undefined,
  now = Date.now(),
): boolean {
  if (!announcement) return false
  if (!announcement.endsAt) return true
  const endsAt = Date.parse(announcement.endsAt)
  return Number.isNaN(endsAt) || endsAt > now
}

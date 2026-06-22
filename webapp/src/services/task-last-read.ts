/**
 * Task 未读状态 localStorage 持久化
 *
 * 从 task-store.ts 拆分出来，避免 task-store 超过 300 行。
 * 记录每个 task 最后读到的 event id，用于派生未读状态。
 */

import { STORAGE_KEYS } from '@/constants/config.js'

/** 从 localStorage 加载所有 task 的 lastReadEventId 映射 */
export function loadLastRead(): Record<string, number> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.TASK_LAST_READ)
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

/** 保存所有 task 的 lastReadEventId 映射到 localStorage */
export function saveLastRead(data: Record<string, number>): void {
  try {
    localStorage.setItem(STORAGE_KEYS.TASK_LAST_READ, JSON.stringify(data))
  } catch {
    // ignore quota / serialization errors
  }
}

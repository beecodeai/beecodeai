/**
 * 收集任务需要克隆的引用代码库 ID 集合。
 *
 * 来源两类，合并去重：
 * - 任务描述 + 全历史评论里临时 @ 的 repo（mention://repo/{id}）。
 *
 * 返回去重后的 ID 列表；无则空数组。
 *
 * 模式与 data-source-collection.ts 对齐。
 */

import type { DrizzleDb } from '../db/database'
import { getTask } from '../db/tasks'
import { listTaskEvents } from '../handlers/task-event-query'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'

export function collectTaskRepoIds(db: DrizzleDb, taskId: string): string[] {
  const task = getTask(db, taskId)
  if (!task) return []
  const allRepoIds = new Set<string>()
  if (task.description) {
    for (const id of extractMentionedRepoIds(task.description)) {
      allRepoIds.add(id)
    }
  }
  try {
    const events = listTaskEvents(taskId)
    for (const event of events) {
      const content = (event as { content?: string }).content
      if (content) {
        for (const id of extractMentionedRepoIds(content)) {
          allRepoIds.add(id)
        }
      }
    }
  } catch (e) {
    console.error(`[repo-collection] Failed to scan task events for repo mentions:`, e)
  }
  return [...allRepoIds]
}

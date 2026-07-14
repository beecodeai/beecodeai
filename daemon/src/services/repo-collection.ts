/**
 * 收集任务需要克隆的引用代码库 ID 集合。
 *
 * 来源两类，合并去重：
 * - 任务 tasks.referenced_repo_ids 字段（从 markdown mention 解析投影的结果，优先使用）
 * - 任务描述 + 全历史评论里临时 @ 的 repo（mention://repo/{id}）— fallback
 *   仅当 tasks.referenced_repo_ids 为空时扫描，兼做存量数据的隐式回填
 *
 * 返回去重后的 ID 列表；无则空数组。
 *
 * 模式与 data-source-collection.ts 对齐。
 */

import type { DrizzleDb } from '../db/database'
import { getTask, updateTask } from '../db/tasks'
import { listTaskEvents } from '../handlers/task-event-query'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'

export function collectTaskRepoIds(db: DrizzleDb, taskId: string): string[] {
  const task = getTask(db, taskId)
  if (!task) return []
  const allRepoIds = new Set<string>()

  // 优先从 tasks 表字段读取（投影结果）
  if (task.referenced_repo_ids.length > 0) {
    for (const id of task.referenced_repo_ids) {
      if (id) allRepoIds.add(id)
    }
  } else {
    // fallback：扫描全量事件（存量兼容 + 隐式回填）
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
    // 隐式回填：把扫描结果写回 tasks 表，后续直接读字段
    const repoIds = [...allRepoIds]
    if (repoIds.length > 0) {
      try {
        updateTask(db, taskId, { referencedRepoIds: repoIds })
      } catch {
        // 回填失败不影响功能
      }
    }
  }

  return [...allRepoIds]
}

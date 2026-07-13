/**
 * 收集任务需要物化的 data source ID 集合。
 *
 * 来源两类，合并去重：
 * - 任务描述 + 全历史评论里临时 @ 的 data source（mention://data-source/{id}）。
 * - 任务所属 repo 关联的数据源（repos.data_source_ids，无需在任务中 @ 即默认可用）。
 *
 * 返回去重后的 ID 列表；无则空数组。
 */

import type { DrizzleDb } from '../db/database'
import { getRepo } from '../db/repos'
import { getTask } from '../db/tasks'
import { listTaskEvents } from '../handlers/task-event-query'
import { extractMentionedDataSourceIds } from '../utils/markdown-mentions'

export function collectTaskDataSourceIds(db: DrizzleDb, taskId: string): string[] {
  const task = getTask(db, taskId)
  if (!task) return []
  const allDsIds = new Set<string>()
  if (task.description) {
    for (const id of extractMentionedDataSourceIds(task.description)) {
      allDsIds.add(id)
    }
  }
  try {
    const events = listTaskEvents(taskId)
    for (const event of events) {
      const content = (event as { content?: string }).content
      if (content) {
        for (const id of extractMentionedDataSourceIds(content)) {
          allDsIds.add(id)
        }
      }
    }
  } catch (e) {
    console.error(
      `[data-source-collection] Failed to scan task events for data-source mentions:`,
      e,
    )
  }
  const repo = getRepo(db, task.repo_id)
  if (repo) {
    for (const id of repo.data_source_ids) {
      if (id) allDsIds.add(id)
    }
  }
  return [...allDsIds]
}

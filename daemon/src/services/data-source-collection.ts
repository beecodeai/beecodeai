/**
 * 收集任务需要物化的 data source ID 集合。
 *
 * 来源三类，合并去重：
 * - 任务 tasks.data_source_ids 字段（从 markdown mention 解析投影的结果，优先使用）
 * - 任务描述 + 全历史评论里临时 @ 的 data source（mention://data-source/{id}）— fallback
 *   仅当 tasks.data_source_ids 为空时扫描，兼做存量数据的隐式回填
 * - 任务所属 repo 关联的数据源（repos.data_source_ids，无需在任务中 @ 即默认可用）。
 *
 * 返回去重后的 ID 列表；无则空数组。
 */

import type { DrizzleDb } from '../db/database'
import { getRepo } from '../db/repos'
import { getTask, updateTask } from '../db/tasks'
import { listTaskEvents } from '../handlers/task-event-query'
import { extractMentionedDataSourceIds } from '../utils/markdown-mentions'

export function collectTaskDataSourceIds(db: DrizzleDb, taskId: string): string[] {
  const task = getTask(db, taskId)
  if (!task) return []
  const allDsIds = new Set<string>()

  // 优先从 tasks 表字段读取（投影结果）
  if (task.data_source_ids.length > 0) {
    for (const id of task.data_source_ids) {
      if (id) allDsIds.add(id)
    }
  } else {
    // fallback：扫描全量事件（存量兼容 + 隐式回填）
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
    // 隐式回填：把扫描结果写回 tasks 表，后续直接读字段
    const dsIds = [...allDsIds]
    if (dsIds.length > 0) {
      try {
        updateTask(db, taskId, { dataSourceIds: dsIds })
      } catch {
        // 回填失败不影响功能
      }
    }
  }

  // repo 默认关联的数据源
  const repo = getRepo(db, task.repo_id)
  if (repo) {
    for (const id of repo.data_source_ids) {
      if (id) allDsIds.add(id)
    }
  }
  return [...allDsIds]
}

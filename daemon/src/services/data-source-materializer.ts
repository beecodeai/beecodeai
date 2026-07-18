/**
 * Data Source 物化服务
 *
 * 把 data source 的 env_text 写入任务级资源目录，所有 Agent 共享。
 *
 * 文件路径：{beecodeaiDir}/tasks/{taskId}/data-sources/{id}.env
 * 权限 0600。数据清理由 TTL 清理器统一负责（见 task-data-cleaner），任务关闭不即时清理。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { getDataSource } from '../db/data-sources'
import type { DrizzleDb } from '../db/database'
import { taskDataSourceEnv, taskDataSourcesDir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'

/**
 * 物化单个数据源到任务资源目录
 */
export async function materializeDataSource(
  db: DrizzleDb,
  taskId: string,
  dataSourceId: string,
): Promise<string | null> {
  const ds = getDataSource(db, dataSourceId)
  if (!ds) return null

  await ensureTaskSubvolume(taskId)
  mkdirSync(taskDataSourcesDir(taskId), { recursive: true })

  const filePath = taskDataSourceEnv(taskId, dataSourceId)
  writeFileSync(filePath, ds.env_text, { mode: 0o600 })

  return filePath
}

/**
 * 物化多个数据源
 */
export async function materializeDataSources(
  db: DrizzleDb,
  taskId: string,
  dataSourceIds: string[],
): Promise<string[]> {
  const paths: string[] = []
  for (const id of dataSourceIds) {
    const path = await materializeDataSource(db, taskId, id)
    if (path) paths.push(path)
  }
  return paths
}

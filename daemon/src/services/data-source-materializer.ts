/**
 * Data Source 物化服务
 *
 * 把 data source 的 env_text 写入任务级资源目录，所有 Agent 共享。
 *
 * 文件路径：{beecodeaiDir}/task-resources/{taskId}/datasources/{id}.env
 * 权限 0600，任务关闭时清理。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDataSource } from '../db/data-sources'
import type { DrizzleDb } from '../db/database'
import { getBeecodeaiDir } from '../env-config'

/**
 * 获取任务级数据源资源目录
 */
export function getTaskResourcesDir(taskId: string): string {
  return join(getBeecodeaiDir(), 'task-resources', taskId, 'datasources')
}

/**
 * 物化单个数据源到任务资源目录
 *
 * 如果是默认路径 .beecodeai/datasources/ 则需要追加 .git/info/exclude
 */
export function materializeDataSource(
  db: DrizzleDb,
  taskId: string,
  dataSourceId: string,
): string | null {
  const ds = getDataSource(db, dataSourceId)
  if (!ds) return null

  const dir = getTaskResourcesDir(taskId)
  mkdirSync(dir, { recursive: true })

  const filePath = join(dir, `${dataSourceId}.env`)
  writeFileSync(filePath, ds.env_text, { mode: 0o600 })

  return filePath
}

/**
 * 物化多个数据源
 */
export function materializeDataSources(
  db: DrizzleDb,
  taskId: string,
  dataSourceIds: string[],
): string[] {
  const paths: string[] = []
  for (const id of dataSourceIds) {
    const path = materializeDataSource(db, taskId, id)
    if (path) paths.push(path)
  }
  return paths
}

export { materializeDataSource as materializeDataSourceByName }

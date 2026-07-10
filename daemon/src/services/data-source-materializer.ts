/**
 * Data Source 物化服务
 *
 * 把 data source 的 env_text 写入任务级资源目录，所有 Agent 共享。
 *
 * 文件路径：{beecodeaiDir}/task-resources/{taskId}/datasources/{id}.env
 * 权限 0600，任务关闭时清理。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDataSource } from '../db/data-sources'
import type { DrizzleDb } from '../db/database'
import { getBeecodeaiDir } from '../env-config'

/**
 * 获取任务级数据源资源目录
 */
export function getTaskResourcesDir(taskId: string): string {
  return join(getBeecodeaiDir(), 'task-resources', taskId)
}

/**
 * 获取任务级数据源目录
 */
function getTaskDatasourcesDir(taskId: string): string {
  return join(getBeecodeaiDir(), 'task-resources', taskId, 'datasources')
}

/**
 * 物化单个数据源到任务资源目录
 */
export function materializeDataSource(
  db: DrizzleDb,
  taskId: string,
  dataSourceId: string,
): string | null {
  const ds = getDataSource(db, dataSourceId)
  if (!ds) return null

  const dir = getTaskDatasourcesDir(taskId)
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

/**
 * 清理任务级资源目录。
 *
 * 在任务关闭时 best-effort 调用，避免密钥文件长期残留。
 * 返回 true 表示目录存在且清理成功，false 表示目录不存在（无需清理）。
 */
export function cleanupTaskResources(taskId: string): boolean {
  const dir = getTaskResourcesDir(taskId)
  try {
    rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

import type { DrizzleDb } from '../db/database'
import { getRepo } from '../db/repos'
import { getTask } from '../db/tasks'
import { getDiskCapacityService } from '../resources/disk-capacity'

/** 在写入 Agent 分配事件前预检 daemon 托管 Task 存储。 */
export async function assertTaskStorageCanCreate(db: DrizzleDb, taskId: string): Promise<void> {
  const task = getTask(db, taskId)
  const repo = task ? getRepo(db, task.repo_id) : undefined
  if (repo?.repo_type === 'local_path' && repo.local_path) return
  await getDiskCapacityService().assertCanCreate()
}

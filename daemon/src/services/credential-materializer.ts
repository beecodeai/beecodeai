/**
 * Credential 物化服务
 *
 * 把 credential 的 env_text 写入任务级资源目录，所有 Agent 共享。
 *
 * 文件路径：{beecodeaiDir}/tasks/{taskId}/credentials/{id}.env
 * 权限 0600。数据清理由 TTL 清理器统一负责（见 task-data-cleaner），任务关闭不即时清理。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { getCredential } from '../db/credentials'
import type { DrizzleDb } from '../db/database'
import { taskCredentialEnv, taskCredentialsDir } from './task-paths'
import { ensureTaskSubvolume } from './task-subvolume'

/**
 * 物化单个凭据到任务资源目录
 */
export async function materializeCredential(
  db: DrizzleDb,
  taskId: string,
  credentialId: string,
): Promise<string | null> {
  const ds = getCredential(db, credentialId)
  if (!ds) return null

  await ensureTaskSubvolume(taskId)
  mkdirSync(taskCredentialsDir(taskId), { recursive: true })

  const filePath = taskCredentialEnv(taskId, credentialId)
  writeFileSync(filePath, ds.env_text, { mode: 0o600 })

  return filePath
}

/**
 * 物化多个凭据
 */
export async function materializeCredentials(
  db: DrizzleDb,
  taskId: string,
  credentialIds: string[],
): Promise<string[]> {
  const paths: string[] = []
  for (const id of credentialIds) {
    const path = await materializeCredential(db, taskId, id)
    if (path) paths.push(path)
  }
  return paths
}

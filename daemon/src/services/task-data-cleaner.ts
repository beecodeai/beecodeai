/**
 * task-data-cleaner — closed task 数据的 TTL 清理器
 *
 * 架构（仿 recurring-scheduler）：
 * - 真值在 DB：扫描 status='closed' 且 closed_at + TTL < now 的任务。
 * - 到期即删除整个 tasks/{taskId}（workdirs + credentials + sessions）。
 * - close/reopen/recurring 滚动都不再即时清理，清理只由本模块负责。
 *
 * 安全：
 * - taskId 合法性由 task-paths.taskRoot 校验（非空、无分隔符、无 . / .. 段）。
 * - 删除前再用 relative 断言目标在 tasksRoot 内（defense-in-depth，rm -rf 第二道防线）。
 * - local_path repo 的用户目录不在 tasks/ 下，永不被触及。
 * - 单个 task 删除失败只记日志，不阻断其他 task。
 *
 * 配置：
 * - BEECODEAI_TASK_DATA_TTL_MS（默认 3 天，0=禁用）
 * - BEECODEAI_TASK_DATA_CLEANUP_INTERVAL_MS（默认 1 小时）
 *
 * 生命周期：startTaskDataCleaner / stopTaskDataCleaner（幂等）。默认随 server 启动
 * （与 recurring 功能开关不同——数据生命周期清理应默认开）。
 */
import { rm } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { getDatabase } from '../db/database'
import { listExpiredClosedTasks } from '../db/tasks'
import { getTaskDataTtlMs, isTaskBtrfsSubvolumesEnabled } from '../env-config'
import { taskRoot, tasksRoot } from './task-paths'
import {
  deleteTaskStorage,
  syncTaskStorageDeletions,
  type TaskStorageDeleteResult,
} from './task-subvolume'

let timer: ReturnType<typeof setInterval> | null = null
let tickRunning = false

/**
 * 校验并返回可安全删除的 task 数据根目录。
 *
 * @throws {Error} taskId 非法，或解析后目标越出 tasksRoot 时抛出
 */
export function safeTaskDataDir(taskId: string): string {
  const target = taskRoot(taskId) // taskId 合法性在此校验
  const rel = relative(tasksRoot(), target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`[task-data-cleaner] 拒绝删除越界路径: ${target}`)
  }
  return target
}

/** 删除单个 task 的数据目录（经安全校验）。异步删除，避免大 workdir 阻塞主线程。 */
export async function deleteTaskData(
  taskId: string,
  options?: { deferSubvolumeSync?: boolean },
): Promise<TaskStorageDeleteResult | undefined> {
  const path = safeTaskDataDir(taskId)
  if (!isTaskBtrfsSubvolumesEnabled()) {
    await rm(path, { recursive: true, force: true })
    return undefined
  }

  const result = options?.deferSubvolumeSync
    ? await deleteTaskStorage(taskId, { sync: false })
    : await deleteTaskStorage(taskId)
  if (result.kind === 'legacy') {
    await rm(path, { recursive: true, force: true })
  }
  console.log(
    JSON.stringify({
      component: 'task-subvolume',
      operation:
        result.kind === 'legacy'
          ? 'legacy-delete'
          : result.kind === 'missing'
            ? result.synced
              ? 'recovery-sync'
              : 'recovery-pending'
            : 'delete',
      taskId,
      storage: result.kind,
      subvolumeId: result.kind === 'subvolume' ? result.subvolumeId : undefined,
      committed: result.committed,
      synced: result.synced,
      elapsedMs: result.elapsedMs,
    }),
  )
  return result
}

/**
 * 单次清理：删除所有 closed_at + TTL 已过期的 task 数据目录。
 *
 * TTL<=0 视为禁用，直接返回。逐 task catch，失败只记日志。
 * 异步删除（fs/promises.rm），避免整个 task root（含 git workdir/node_modules）
 * 的递归删除阻塞 daemon 主线程。
 *
 * @param now 当前时间戳（ms），显式传入便于测试
 */
export async function runOnce(now: number): Promise<void> {
  const ttl = getTaskDataTtlMs()
  if (ttl <= 0) return

  if (tickRunning) {
    console.warn('[task-data-cleaner] Previous tick still running, skip')
    return
  }
  tickRunning = true
  try {
    const db = getDatabase()
    const cutoff = now - ttl
    const expired = listExpiredClosedTasks(db, cutoff)
    const btrfsEnabled = isTaskBtrfsSubvolumesEnabled()
    const deletedSubvolumeIds: number[] = []
    let recoverySyncRequired = false
    for (const task of expired) {
      try {
        const result = await deleteTaskData(task.id, {
          deferSubvolumeSync: btrfsEnabled,
        })
        if (result?.kind === 'subvolume') deletedSubvolumeIds.push(result.subvolumeId)
        if (result?.kind === 'missing') recoverySyncRequired = true
        console.log(`[task-data-cleaner] Deleted data for closed task ${task.id}`)
      } catch (e) {
        console.error(`[task-data-cleaner] delete ${task.id} failed:`, e)
      }
    }
    if (btrfsEnabled && (recoverySyncRequired || deletedSubvolumeIds.length > 0)) {
      if (recoverySyncRequired) await syncTaskStorageDeletions()
      else await syncTaskStorageDeletions(deletedSubvolumeIds)
    }
  } finally {
    tickRunning = false
  }
}

/**
 * 启动清理器。重复调用幂等。TTL<=0 时不启动。
 *
 * @param intervalMs 扫描间隔（ms）
 */
export function startTaskDataCleaner(intervalMs: number): void {
  if (timer) return
  const ttl = getTaskDataTtlMs()
  if (ttl <= 0) {
    console.log('[task-data-cleaner] Disabled (BEECODEAI_TASK_DATA_TTL_MS=0)')
    return
  }
  timer = setInterval(() => {
    void runOnce(Date.now()).catch((e) => {
      console.error('[task-data-cleaner] tick failed:', e)
    })
  }, intervalMs)
  console.log(`[task-data-cleaner] Started (ttl=${ttl}ms interval=${intervalMs}ms)`)
}

/** 停止清理器。重复调用幂等。 */
export function stopTaskDataCleaner(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
    console.log('[task-data-cleaner] Stopped')
  }
}

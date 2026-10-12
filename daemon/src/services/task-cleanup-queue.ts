/**
 * 待 root 回收的任务清理请求：`<dataRoot>/task-cleanup/<taskId>` 标记文件。
 *
 * 单真源：文件存在 = 待回收；内容 = 入队时间（epoch ms）；mtime = 最后一次尝试时间。
 * 无队列上限、无超龄：待回收数天然受本机任务目录数约束。
 */
import { lstat, mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const TASK_CLEANUP_DIR_NAME = 'task-cleanup'

export interface TaskCleanupMarker {
  taskId: number
  /** 入队时间（写入文件内容的 epoch ms）；文件损坏时退回 mtime。 */
  enqueuedAt: number
  /** 最后一次尝试时间（文件 mtime）；用于轮转排序。 */
  attemptedAt: number
}

function assertTaskId(taskId: number): void {
  if (!Number.isSafeInteger(taskId) || taskId <= 0)
    throw new Error(`invalid task id for cleanup marker: ${taskId}`)
}

export function taskCleanupDir(dataRoot: string): string {
  return join(dataRoot, TASK_CLEANUP_DIR_NAME)
}

export function taskCleanupMarkerPath(dataRoot: string, taskId: number): string {
  assertTaskId(taskId)
  return join(taskCleanupDir(dataRoot), String(taskId))
}

/** 入队；已存在则 no-op（不覆盖首次入队时间）。 */
export async function enqueueTaskCleanup(
  dataRoot: string,
  taskId: number,
  now: number,
): Promise<void> {
  const path = taskCleanupMarkerPath(dataRoot, taskId)
  await mkdir(taskCleanupDir(dataRoot), { recursive: true })
  try {
    await writeFile(path, `${Math.trunc(now)}\n`, { flag: 'wx' })
  } catch (error) {
    if ((error as { code?: string }).code === 'EEXIST') return
    throw error
  }
}

/** 列出所有标记；内容即入队时间，mtime 即最后尝试时间。 */
export async function listTaskCleanups(dataRoot: string): Promise<TaskCleanupMarker[]> {
  let names: string[]
  try {
    names = await readdir(taskCleanupDir(dataRoot))
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
  const markers: TaskCleanupMarker[] = []
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue
    const taskId = Number(name)
    if (!Number.isSafeInteger(taskId) || taskId <= 0) continue
    const path = join(taskCleanupDir(dataRoot), name)
    try {
      const [text, stat] = await Promise.all([readFile(path, 'utf8'), lstat(path)])
      const enqueuedAt = Number.parseInt(text.trim(), 10)
      markers.push({
        taskId,
        enqueuedAt: Number.isFinite(enqueuedAt) ? enqueuedAt : stat.mtimeMs,
        attemptedAt: stat.mtimeMs,
      })
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') continue
      throw error
    }
  }
  return markers
}

export async function removeTaskCleanup(dataRoot: string, taskId: number): Promise<void> {
  await rm(taskCleanupMarkerPath(dataRoot, taskId), { force: true })
}

/** 尝试前把 mtime 更新为 now：失败的任务因此排到队尾，下一轮不再优先。 */
export async function markTaskCleanupAttempted(
  dataRoot: string,
  taskId: number,
  now: number,
): Promise<void> {
  const time = new Date(now)
  await utimes(taskCleanupMarkerPath(dataRoot, taskId), time, time)
}

/**
 * 对账标记：
 * - 目录已不存在（presentIds 不含）→ 确定的物理事实，任何一轮都清标记并计入 cleanedTaskIds；
 * - 目录在但不是候选（reopen）→ 只在 confirmNonCandidate（整轮成功拿到 Server 候选）时清。
 */
export async function reconcileTaskCleanups(
  dataRoot: string,
  markers: readonly TaskCleanupMarker[],
  presentIds: ReadonlySet<number>,
  candidateIds: ReadonlySet<number>,
  confirmNonCandidate: boolean,
): Promise<{ cleanedTaskIds: number[] }> {
  const cleanedTaskIds: number[] = []
  for (const marker of markers) {
    if (!presentIds.has(marker.taskId)) {
      await removeTaskCleanup(dataRoot, marker.taskId)
      cleanedTaskIds.push(marker.taskId)
    } else if (confirmNonCandidate && !candidateIds.has(marker.taskId)) {
      await removeTaskCleanup(dataRoot, marker.taskId)
    }
  }
  return { cleanedTaskIds }
}

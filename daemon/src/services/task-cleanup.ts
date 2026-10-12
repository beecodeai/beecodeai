/** Canonical lifecycle cleanup for one managed Task root. */

import { lstat as defaultLstat, rm as defaultRm, unlink as defaultUnlink } from 'node:fs/promises'
import { taskRoot as defaultTaskRoot } from './task-paths'
import {
  deleteNestedTaskStorage,
  deleteTaskStorage,
  inspectTaskStorage,
  type TaskStorage,
} from './task-subvolume'

type CleanupResult = { status: 'cleaned' | 'already-cleaned' }
type InspectTaskStorage = (taskId: number) => Promise<TaskStorage>
type DeleteTaskStorage = (taskId: number) => Promise<unknown>
type DeleteNestedTaskStorage = (taskId: number) => Promise<{ deleted: number }>
type LstatResult = { isDirectory(): boolean }
type Lstat = (path: string) => Promise<LstatResult>
type Remove = (path: string, options: { recursive: true; force: false }) => Promise<void>
type Unlink = (path: string) => Promise<void>

export type TaskCleanupReasonCode =
  | 'permission-denied'
  | 'subvolume-delete-failed'
  | 'busy'
  | 'unknown'

/**
 * 清理失败：把底层错误归类成稳定 reasonCode，并给出可直接展示的中文文案。
 * `rawError` 保留原始错误供日志定位；session-manager 会把归类带进 RpcError.data，
 * 供 TaskSweep 记录"哪个任务、为什么删不掉"。
 */
export class TaskCleanupError extends Error {
  constructor(
    readonly reasonCode: TaskCleanupReasonCode,
    readonly reasonMessage: string,
    readonly rawError?: unknown,
  ) {
    super(reasonMessage)
    this.name = 'TaskCleanupError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toTaskCleanupError(
  error: unknown,
  storageKind: 'subvolume' | 'directory',
): TaskCleanupError {
  if (error instanceof TaskCleanupError) return error
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
  if (code === 'EPERM' || code === 'EACCES') {
    return new TaskCleanupError(
      'permission-denied',
      '删除失败：目录内有 root 属主残留（权限不足）',
      error,
    )
  }
  if (code === 'ENOTEMPTY' || code === 'EBUSY') {
    return new TaskCleanupError('busy', '任务目录仍被占用，稍后重试', error)
  }
  if (storageKind === 'subvolume') {
    return new TaskCleanupError(
      'subvolume-delete-failed',
      `删除失败：无法删除任务目录子卷（${errorMessage(error)}）`,
      error,
    )
  }
  return new TaskCleanupError('unknown', `删除失败：${errorMessage(error)}`, error)
}

export interface TaskCleanupServiceOptions {
  taskRoot?: (taskId: number) => string
  inspect?: InspectTaskStorage
  deleteTaskStorage?: DeleteTaskStorage
  deleteNestedTaskStorage?: DeleteNestedTaskStorage
  lstat?: Lstat
  rm?: Remove
  unlink?: Unlink
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export interface TaskCleanupService {
  cleanup(taskId: number): Promise<CleanupResult>
}

export function createTaskCleanupService(
  options: TaskCleanupServiceOptions = {},
): TaskCleanupService {
  const taskRoot = options.taskRoot ?? defaultTaskRoot
  const inspect = options.inspect ?? inspectTaskStorage
  const removeSubvolume = options.deleteTaskStorage ?? deleteTaskStorage
  const removeNestedSubvolumes = options.deleteNestedTaskStorage ?? deleteNestedTaskStorage
  const lstat = options.lstat ?? defaultLstat
  const rm = options.rm ?? defaultRm
  const unlink = options.unlink ?? defaultUnlink

  async function removeDirectory(path: string): Promise<CleanupResult> {
    try {
      await lstat(path)
    } catch (error) {
      if (isNotFound(error)) return { status: 'already-cleaned' }
      throw error
    }
    await rm(path, { recursive: true, force: false })
    return { status: 'cleaned' }
  }

  async function cleanup(taskId: number): Promise<CleanupResult> {
    const path = taskRoot(taskId)
    let stat: LstatResult
    try {
      stat = await lstat(path)
    } catch (error) {
      if (isNotFound(error)) return { status: 'already-cleaned' }
      throw error
    }
    // 符号链接/普通文件：unlink 删除入口本身，不跟随（不会动链接目标）。
    if (!stat.isDirectory()) {
      await unlink(path)
      return { status: 'cleaned' }
    }
    const storage = await inspect(taskId)
    if (storage.kind === 'missing') return { status: 'already-cleaned' }
    const storageKind = storage.kind === 'subvolume' ? 'subvolume' : 'directory'
    const cleanupOnce = async (): Promise<CleanupResult> => {
      if (storage.kind === 'subvolume') {
        await removeSubvolume(taskId)
        return { status: 'cleaned' }
      }
      return removeDirectory(path)
    }
    try {
      try {
        return await cleanupOnce()
      } catch (error) {
        const nested = await removeNestedSubvolumes(taskId)
        if (nested.deleted === 0) throw error
        return await cleanupOnce()
      }
    } catch (error) {
      throw toTaskCleanupError(error, storageKind)
    }
  }

  return { cleanup }
}

const defaultService = createTaskCleanupService()

export function cleanupTaskStorage(taskId: number): Promise<CleanupResult> {
  return defaultService.cleanup(taskId)
}

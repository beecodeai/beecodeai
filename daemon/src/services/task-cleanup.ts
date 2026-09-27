/** Canonical lifecycle cleanup for one managed Task root. */

import { lstat as defaultLstat, rm as defaultRm } from 'node:fs/promises'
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
type Lstat = (path: string) => Promise<unknown>
type Remove = (path: string, options: { recursive: true; force: false }) => Promise<void>

export interface TaskCleanupServiceOptions {
  taskRoot?: (taskId: number) => string
  inspect?: InspectTaskStorage
  deleteTaskStorage?: DeleteTaskStorage
  deleteNestedTaskStorage?: DeleteNestedTaskStorage
  lstat?: Lstat
  rm?: Remove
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
    const storage = await inspect(taskId)
    if (storage.kind === 'missing') return { status: 'already-cleaned' }
    const cleanupOnce = async (): Promise<CleanupResult> => {
      if (storage.kind === 'subvolume') {
        await removeSubvolume(taskId)
        return { status: 'cleaned' }
      }
      return removeDirectory(path)
    }
    try {
      return await cleanupOnce()
    } catch (error) {
      const nested = await removeNestedSubvolumes(taskId)
      if (nested.deleted === 0) throw error
      return cleanupOnce()
    }
  }

  return { cleanup }
}

const defaultService = createTaskCleanupService()

export function cleanupTaskStorage(taskId: number): Promise<CleanupResult> {
  return defaultService.cleanup(taskId)
}

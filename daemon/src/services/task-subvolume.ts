/** Btrfs Task 子卷操作：唯一的 sudo btrfs 调用入口。 */

import { execFile } from 'node:child_process'
import { lstat as defaultLstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isTaskBtrfsSubvolumesEnabled } from '../env-config'
import { tasksRoot } from './task-paths'

const execFileAsync = promisify(execFile)
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

type LstatResult = { isDirectory(): boolean; isSymbolicLink(): boolean }

export type TaskStorage =
  | { kind: 'disabled' }
  | { kind: 'missing' }
  | { kind: 'subvolume'; subvolumeId: number }
  | { kind: 'legacy' }

export type TaskStorageDeleteResult = TaskStorage & {
  committed?: boolean
  synced?: boolean
  elapsedMs: number
}

export interface TaskSubvolumeService {
  ensure(taskId: string): Promise<TaskStorage>
  inspect(taskId: string): Promise<TaskStorage>
  delete(taskId: string): Promise<TaskStorageDeleteResult>
}

export interface TaskSubvolumeServiceOptions {
  enabled: boolean
  tasksRoot: string
  run?: (args: string[]) => Promise<{ stdout: string; stderr: string }>
  lstat?: (path: string) => Promise<LstatResult>
}

function assertTaskId(taskId: string): void {
  if (!SAFE_TASK_ID.test(taskId)) {
    throw new Error(`[task-subvolume] invalid task id: ${taskId}`)
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function isLegacySubvolumeError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'stderr' in error &&
    typeof error.stderr === 'string' &&
    error.stderr.includes('Not a Btrfs subvolume')
  )
}

function parseSubvolumeId(stdout: string): number {
  const match = stdout.match(/^Subvolume ID:\s*(\d+)\s*$/m)
  if (!match) throw new Error('[task-subvolume] btrfs show output has no Subvolume ID')
  return Number(match[1])
}

async function defaultRun(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('/usr/bin/sudo', args, {
    env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

export function createTaskSubvolumeService(
  options: TaskSubvolumeServiceOptions,
): TaskSubvolumeService {
  const run = options.run ?? defaultRun
  const lstat = options.lstat ?? defaultLstat

  function target(taskId: string): string {
    assertTaskId(taskId)
    return join(options.tasksRoot, taskId)
  }

  async function inspect(taskId: string): Promise<TaskStorage> {
    if (!options.enabled) return { kind: 'disabled' }

    const path = target(taskId)
    let stat: LstatResult
    try {
      stat = await lstat(path)
    } catch (error) {
      if (isNotFound(error)) return { kind: 'missing' }
      throw error
    }
    if (stat.isSymbolicLink())
      throw new Error(`[task-subvolume] task root is a symbolic link: ${path}`)
    if (!stat.isDirectory())
      throw new Error(`[task-subvolume] task root is not a directory: ${path}`)

    try {
      const { stdout } = await run(['-n', '/usr/bin/btrfs', 'subvolume', 'show', path])
      return { kind: 'subvolume', subvolumeId: parseSubvolumeId(stdout) }
    } catch (error) {
      if (isLegacySubvolumeError(error)) return { kind: 'legacy' }
      throw error
    }
  }

  async function ensure(taskId: string): Promise<TaskStorage> {
    const current = await inspect(taskId)
    if (current.kind !== 'missing') return current

    const path = target(taskId)
    try {
      await run(['-n', '/usr/bin/btrfs', 'subvolume', 'create', path])
    } catch (error) {
      // 并发首次创建时，另一个调用可能已完成；重新识别后才接受。
      const afterRace = await inspect(taskId)
      if (afterRace.kind === 'subvolume') return afterRace
      throw error
    }

    const created = await inspect(taskId)
    if (created.kind !== 'subvolume') {
      throw new Error(`[task-subvolume] create did not produce a subvolume: ${path}`)
    }
    return created
  }

  async function deleteTask(taskId: string): Promise<TaskStorageDeleteResult> {
    const startedAt = Date.now()
    const current = await inspect(taskId)
    if (current.kind !== 'subvolume') return { ...current, elapsedMs: Date.now() - startedAt }

    const path = target(taskId)
    await run(['-n', '/usr/bin/btrfs', 'subvolume', 'delete', '--commit-after', path])
    await run([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'sync',
      options.tasksRoot,
      String(current.subvolumeId),
    ])
    return {
      kind: 'subvolume',
      subvolumeId: current.subvolumeId,
      committed: true,
      synced: true,
      elapsedMs: Date.now() - startedAt,
    }
  }

  return { ensure, inspect, delete: deleteTask }
}

let defaultService: TaskSubvolumeService | undefined

function getDefaultService(): TaskSubvolumeService {
  defaultService ??= createTaskSubvolumeService({
    enabled: isTaskBtrfsSubvolumesEnabled(),
    tasksRoot: tasksRoot(),
  })
  return defaultService
}

export function ensureTaskSubvolume(taskId: string): Promise<TaskStorage> {
  return getDefaultService().ensure(taskId)
}

export function inspectTaskStorage(taskId: string): Promise<TaskStorage> {
  return getDefaultService().inspect(taskId)
}

export function deleteTaskStorage(taskId: string): Promise<TaskStorageDeleteResult> {
  return getDefaultService().delete(taskId)
}

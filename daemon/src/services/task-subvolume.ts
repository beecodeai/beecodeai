/** Btrfs Task 子卷生命周期操作。 */

import { lstat as defaultLstat, mkdir as defaultMkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isTaskBtrfsSubvolumesEnabled } from '../env-config'
import { runSudo } from './btrfs-command'
import { tasksRoot } from './task-paths'

type LstatResult = { isDirectory(): boolean; isSymbolicLink(): boolean }
type OwnerLstatResult = LstatResult & { uid: number; gid: number }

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
  delete(taskId: string, options?: { sync?: boolean }): Promise<TaskStorageDeleteResult>
  sync(subvolumeIds?: number[]): Promise<void>
}

export interface TaskSubvolumeServiceOptions {
  enabled: boolean
  tasksRoot: string
  run?: (args: string[]) => Promise<{ stdout: string; stderr: string }>
  lstat?: (path: string) => Promise<LstatResult>
  ownerLstat?: (path: string) => Promise<OwnerLstatResult>
  mkdir?: (path: string, options: { recursive: true }) => Promise<void>
  owner?: { uid: number; gid: number }
}

function assertTaskId(taskId: string): void {
  if (
    !taskId ||
    taskId.trim() === '' ||
    taskId.includes('/') ||
    taskId.includes('\\') ||
    taskId === '.' ||
    taskId === '..'
  ) {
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
  const match = stdout.match(/^\s*Subvolume ID:\s*(\d+)\s*$/m)
  if (!match) throw new Error('[task-subvolume] btrfs show output has no Subvolume ID')
  return Number(match[1])
}

function currentProcessOwner(): { uid: number; gid: number } {
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid === undefined || gid === undefined) {
    throw new Error('[task-subvolume] Btrfs subvolumes require POSIX uid/gid support')
  }
  return { uid, gid }
}

async function defaultRun(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return runSudo(args)
}

export function createTaskSubvolumeService(
  options: TaskSubvolumeServiceOptions,
): TaskSubvolumeService {
  const run = options.run ?? defaultRun
  const lstat = options.lstat ?? defaultLstat
  const ownerLstat = options.ownerLstat ?? defaultLstat
  const mkdir = options.mkdir ?? defaultMkdir
  const owner = options.owner ?? currentProcessOwner()

  function target(taskId: string): string {
    assertTaskId(taskId)
    return join(options.tasksRoot, taskId)
  }

  async function repairSubvolumeOwner(path: string): Promise<void> {
    const stat = await ownerLstat(path)
    if (stat.isSymbolicLink())
      throw new Error(`[task-subvolume] task root is a symbolic link: ${path}`)
    if (!stat.isDirectory())
      throw new Error(`[task-subvolume] task root is not a directory: ${path}`)
    if (stat.uid === owner.uid && stat.gid === owner.gid) return

    await run(['-n', '/usr/bin/chown', '--', `${owner.uid}:${owner.gid}`, path])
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
    if (current.kind === 'subvolume') {
      await repairSubvolumeOwner(target(taskId))
      return current
    }
    if (current.kind !== 'missing') return current

    // btrfs subvolume create 不会递归创建父目录；首次写入前先保证 tasks 集合根存在。
    await mkdir(options.tasksRoot, { recursive: true })
    const path = target(taskId)
    try {
      await run(['-n', '/usr/bin/btrfs', 'subvolume', 'create', path])
    } catch (error) {
      // 并发首次创建时，另一个调用可能已完成；重新识别后才接受。
      const afterRace = await inspect(taskId)
      if (afterRace.kind === 'subvolume') {
        await repairSubvolumeOwner(path)
        return afterRace
      }
      throw error
    }

    // sudo 创建的子卷默认归 root；交回 daemon 用户，否则后续普通 workdir 无法写入。
    await run(['-n', '/usr/bin/chown', '--', `${owner.uid}:${owner.gid}`, path])

    const created = await inspect(taskId)
    if (created.kind !== 'subvolume') {
      throw new Error(`[task-subvolume] create did not produce a subvolume: ${path}`)
    }
    return created
  }

  async function sync(subvolumeIds?: number[]): Promise<void> {
    await run([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'sync',
      options.tasksRoot,
      ...(subvolumeIds ?? []).map(String),
    ])
  }

  async function deleteTask(
    taskId: string,
    deleteOptions?: { sync?: boolean },
  ): Promise<TaskStorageDeleteResult> {
    const startedAt = Date.now()
    const shouldSync = deleteOptions?.sync !== false
    const current = await inspect(taskId)
    if (current.kind === 'missing') {
      // delete 已移除目录但进程在 targeted sync 前重启时，ID 已不可再取得。
      // 无 ID sync 会等待当前文件系统全部挂起的子卷删除，完成恢复验证。
      if (shouldSync) await sync()
      return { kind: 'missing', synced: shouldSync, elapsedMs: Date.now() - startedAt }
    }
    if (current.kind !== 'subvolume') return { ...current, elapsedMs: Date.now() - startedAt }

    const path = target(taskId)
    await run(['-n', '/usr/bin/btrfs', 'subvolume', 'delete', '--commit-after', path])
    if (shouldSync) await sync([current.subvolumeId])
    return {
      kind: 'subvolume',
      subvolumeId: current.subvolumeId,
      committed: true,
      synced: shouldSync,
      elapsedMs: Date.now() - startedAt,
    }
  }

  return { ensure, inspect, delete: deleteTask, sync }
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

export function deleteTaskStorage(
  taskId: string,
  options?: { sync?: boolean },
): Promise<TaskStorageDeleteResult> {
  return getDefaultService().delete(taskId, options)
}

export function syncTaskStorageDeletions(subvolumeIds?: number[]): Promise<void> {
  return getDefaultService().sync(subvolumeIds)
}

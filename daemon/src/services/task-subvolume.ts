/** Task 根的 Btrfs 子卷或普通目录生命周期。 */

import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import {
  access as defaultAccess,
  lstat as defaultLstat,
  mkdir as defaultMkdir,
  readdir as defaultReaddir,
  statfs as defaultStatfs,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { BTRFS_EXECUTABLE, runBtrfs } from './btrfs-command'
import { tasksRoot } from './task-paths'

const execFileAsync = promisify(execFile)
const BTRFS_SUPER_MAGIC = 0x9123683en
const COMMAND_TIMEOUT_MS = 1_000

type LstatResult = {
  ino?: number | bigint
  isDirectory(): boolean
  isSymbolicLink(): boolean
}
type RunBtrfs = (args: string[]) => Promise<{ stdout: string; stderr: string }>

export type TaskStorageBackend = 'btrfs' | 'directory'

export interface TaskStorageBackendResolverOptions {
  targetPath: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  dirname?: (path: string) => string
  statfs?: (path: string) => Promise<{ type: bigint | number }>
  access?: (path: string, mode: number) => Promise<void>
  mkdir?: (path: string, options: { recursive: true }) => Promise<unknown>
  readMountOptions?: (path: string) => Promise<ReadonlySet<string>>
}

async function defaultReadMountOptions(path: string): Promise<ReadonlySet<string>> {
  const { stdout } = await execFileAsync('/usr/bin/findmnt', ['-n', '-o', 'OPTIONS', '-T', path], {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  return new Set(stdout.trim().split(',').filter(Boolean))
}

export async function resolveTaskStorageBackend(
  options: TaskStorageBackendResolverOptions,
): Promise<TaskStorageBackend> {
  if ((options.platform ?? process.platform) !== 'linux') return 'directory'
  const exists = options.exists ?? existsSync
  const parent = options.dirname ?? dirname
  let target = options.targetPath
  while (!exists(target)) {
    const next = parent(target)
    if (next === target) break
    target = next
  }

  let filesystemType: bigint
  try {
    const stat = await (options.statfs ?? ((path) => defaultStatfs(path, { bigint: true })))(target)
    filesystemType = BigInt(stat.type)
  } catch {
    return 'directory'
  }
  if (filesystemType !== BTRFS_SUPER_MAGIC) return 'directory'

  const access = options.access ?? defaultAccess
  const mkdir = options.mkdir ?? defaultMkdir
  const readMountOptions = options.readMountOptions ?? defaultReadMountOptions
  try {
    await access(BTRFS_EXECUTABLE, constants.X_OK)
    const mountOptions = await readMountOptions(target)
    if (!mountOptions.has('user_subvol_rm_allowed')) return 'directory'
    await mkdir(options.targetPath, { recursive: true })
    await access(options.targetPath, constants.W_OK)
    return 'btrfs'
  } catch {
    return 'directory'
  }
}

export type TaskStorage =
  | { kind: 'missing' }
  | { kind: 'subvolume'; subvolumeId: number }
  | { kind: 'directory' }

export type TaskStorageDeleteResult = TaskStorage & {
  committed?: boolean
  elapsedMs: number
}

export interface TaskSubvolumeService {
  ensure(taskId: number): Promise<TaskStorage>
  inspect(taskId: number): Promise<TaskStorage>
  delete(taskId: number): Promise<TaskStorageDeleteResult>
  deleteNested(taskId: number): Promise<{ deleted: number }>
}

export interface TaskSubvolumeServiceOptions {
  backend: TaskStorageBackend | (() => Promise<TaskStorageBackend>)
  tasksRoot: string
  run?: RunBtrfs
  lstat?: (path: string) => Promise<LstatResult>
  readdir?: (path: string) => Promise<string[]>
}

function assertTaskId(taskId: number): void {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('Invalid Task id')
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function parseRootId(stdout: string): number {
  const value = stdout.trim()
  if (!/^\d+$/.test(value)) throw new Error(`[task-subvolume] invalid rootid: ${value}`)
  const rootId = Number(value)
  if (!Number.isSafeInteger(rootId) || rootId <= 0) {
    throw new Error(`[task-subvolume] invalid rootid: ${value}`)
  }
  return rootId
}

export function createTaskSubvolumeService(
  options: TaskSubvolumeServiceOptions,
): TaskSubvolumeService {
  const run = options.run ?? runBtrfs
  const lstat = options.lstat ?? defaultLstat
  const readdir = options.readdir ?? ((path: string) => defaultReaddir(path))
  let backendPromise: Promise<TaskStorageBackend> | undefined

  function backend(): Promise<TaskStorageBackend> {
    backendPromise ??= Promise.resolve(
      typeof options.backend === 'function' ? options.backend() : options.backend,
    )
    return backendPromise
  }

  function target(taskId: number): string {
    assertTaskId(taskId)
    return join(options.tasksRoot, String(taskId))
  }

  async function rootId(path: string): Promise<number> {
    const { stdout } = await run(['inspect-internal', 'rootid', path])
    return parseRootId(stdout)
  }

  async function inspect(taskId: number): Promise<TaskStorage> {
    const path = target(taskId)
    let stat: LstatResult
    try {
      stat = await lstat(path)
    } catch (error) {
      if (isNotFound(error)) return { kind: 'missing' }
      throw error
    }

    if ((await backend()) === 'directory') {
      if (stat.isDirectory() || stat.isSymbolicLink()) return { kind: 'directory' }
      throw new Error(`[task-subvolume] task root is not a directory: ${path}`)
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`[task-subvolume] task root is a symbolic link: ${path}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`[task-subvolume] task root is not a directory: ${path}`)
    }
    const parentRootId = await rootId(options.tasksRoot)
    const taskRootId = await rootId(path)
    return parentRootId === taskRootId
      ? { kind: 'directory' }
      : { kind: 'subvolume', subvolumeId: taskRootId }
  }

  async function ensure(taskId: number): Promise<TaskStorage> {
    const current = await inspect(taskId)
    if (current.kind !== 'missing') return current
    if ((await backend()) === 'directory') return current

    const path = target(taskId)
    try {
      await run(['subvolume', 'create', path])
    } catch (error) {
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

  async function deleteTask(taskId: number): Promise<TaskStorageDeleteResult> {
    const startedAt = Date.now()
    const current = await inspect(taskId)
    if (current.kind !== 'subvolume') return { ...current, elapsedMs: Date.now() - startedAt }

    await run(['subvolume', 'delete', '--commit-after', target(taskId)])
    return {
      ...current,
      committed: true,
      elapsedMs: Date.now() - startedAt,
    }
  }

  async function deleteNested(taskId: number): Promise<{ deleted: number }> {
    if ((await backend()) !== 'btrfs') return { deleted: 0 }
    const root = target(taskId)
    let rootStat: LstatResult
    try {
      rootStat = await lstat(root)
    } catch (error) {
      if (isNotFound(error)) return { deleted: 0 }
      throw error
    }
    if (rootStat.isSymbolicLink()) {
      throw new Error(`[task-subvolume] task root is a symbolic link: ${root}`)
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`[task-subvolume] task root is not a directory: ${root}`)
    }

    const nested: string[] = []
    const pending: Array<{ path: string; subvolume: boolean; visited: boolean }> = [
      { path: root, subvolume: false, visited: false },
    ]
    while (pending.length > 0) {
      const current = pending.pop()
      if (!current) break
      if (current.visited) {
        if (current.subvolume) nested.push(current.path)
        continue
      }

      let names: string[]
      try {
        names = await readdir(current.path)
      } catch (error) {
        if (isNotFound(error)) continue
        throw error
      }
      const childDirectories: Array<{ path: string; subvolume: boolean }> = []
      for (const name of names) {
        const child = join(current.path, name)
        let stat: LstatResult
        try {
          stat = await lstat(child)
        } catch (error) {
          if (isNotFound(error)) continue
          throw error
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue
        childDirectories.push({ path: child, subvolume: Number(stat.ino) === 256 })
      }
      if (current.subvolume) pending.push({ ...current, visited: true })
      for (let index = childDirectories.length - 1; index >= 0; index -= 1) {
        pending.push({ ...childDirectories[index], visited: false })
      }
    }

    for (const path of nested) {
      await run(['subvolume', 'delete', '--commit-after', path])
    }
    return { deleted: nested.length }
  }

  return { ensure, inspect, delete: deleteTask, deleteNested }
}

let defaultService: { tasksRoot: string; service: TaskSubvolumeService } | undefined

function getDefaultService(): TaskSubvolumeService {
  const currentTasksRoot = tasksRoot()
  if (defaultService?.tasksRoot !== currentTasksRoot) {
    defaultService = {
      tasksRoot: currentTasksRoot,
      service: createTaskSubvolumeService({
        backend: () => resolveTaskStorageBackend({ targetPath: currentTasksRoot }),
        tasksRoot: currentTasksRoot,
      }),
    }
  }
  return defaultService.service
}

export function ensureTaskSubvolume(taskId: number): Promise<TaskStorage> {
  return getDefaultService().ensure(taskId)
}

export function inspectTaskStorage(taskId: number): Promise<TaskStorage> {
  return getDefaultService().inspect(taskId)
}

export function deleteTaskStorage(taskId: number): Promise<TaskStorageDeleteResult> {
  return getDefaultService().delete(taskId)
}

export function deleteNestedTaskStorage(taskId: number): Promise<{ deleted: number }> {
  return getDefaultService().deleteNested(taskId)
}

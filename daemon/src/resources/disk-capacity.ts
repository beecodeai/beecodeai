import { existsSync } from 'node:fs'
import { statfs as nodeStatfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getDiskCapacityThresholds } from '../env-config'
import { tasksRoot } from '../services/task-paths'
import { getBtrfsHealthService } from './btrfs-health'

export type DiskCapacityStatus = 'ok' | 'warning' | 'critical' | 'unavailable'

export interface DiskCapacityThresholds {
  warningPercent: number
  blockPercent: number
}

export interface DiskCapacity {
  status: Exclude<DiskCapacityStatus, 'unavailable'>
  path: string
  totalBytes: number
  availableBytes: number
  usedBytes: number
  warningPercent: number
  blockPercent: number
  usedPercent: number
}

type StatfsResult = { blocks: bigint; bavail: bigint; bsize: bigint }

export interface DiskCapacityServiceOptions {
  targetPath: string
  exists: (path: string) => boolean
  dirname: (path: string) => string
  statfs: (path: string) => Promise<StatfsResult>
  thresholds: DiskCapacityThresholds
  assertAdditionalCanCreate?: () => Promise<unknown>
}

export class DiskSpaceInsufficientError extends Error {
  constructor(readonly capacity: DiskCapacity) {
    super(`磁盘空间不足（已使用 ${capacity.usedPercent}%），无法创建新的工作目录`)
    this.name = 'DiskSpaceInsufficientError'
  }
}

export class DiskCapacityUnavailableError extends Error {
  constructor(readonly cause: unknown) {
    super('无法读取工作目录所在磁盘的可用空间，拒绝创建新的工作目录')
    this.name = 'DiskCapacityUnavailableError'
  }
}

export interface DiskCapacityService {
  read(): Promise<DiskCapacity>
  assertCanCreate(): Promise<DiskCapacity>
}

function findExistingAncestor(
  targetPath: string,
  exists: (path: string) => boolean,
  parent: (path: string) => string,
): string {
  let current = targetPath
  while (!exists(current)) {
    const next = parent(current)
    if (next === current) return current
    current = next
  }
  return current
}

export function createDiskCapacityService(
  options: DiskCapacityServiceOptions,
): DiskCapacityService {
  async function read(): Promise<DiskCapacity> {
    const path = findExistingAncestor(options.targetPath, options.exists, options.dirname)
    try {
      const result = await options.statfs(path)
      const totalBytes = Number(result.blocks * result.bsize)
      const availableBytes = Number(result.bavail * result.bsize)
      const usedPercent =
        Math.round((Number(result.blocks - result.bavail) / Number(result.blocks)) * 100 * 100) /
        100
      const status =
        usedPercent >= options.thresholds.blockPercent
          ? 'critical'
          : usedPercent >= options.thresholds.warningPercent
            ? 'warning'
            : 'ok'
      return {
        status,
        path,
        totalBytes: totalBytes,
        availableBytes: availableBytes,
        usedBytes: totalBytes - availableBytes,
        warningPercent: options.thresholds.warningPercent,
        blockPercent: options.thresholds.blockPercent,
        usedPercent: usedPercent,
      }
    } catch (error) {
      throw new DiskCapacityUnavailableError(error)
    }
  }

  return {
    read,
    async assertCanCreate(): Promise<DiskCapacity> {
      const capacity = await read()
      if (capacity.status === 'critical') throw new DiskSpaceInsufficientError(capacity)
      await options.assertAdditionalCanCreate?.()
      return capacity
    },
  }
}

export function createDefaultDiskCapacityService(
  targetPath: string,
  thresholds: DiskCapacityThresholds,
): DiskCapacityService {
  return createDiskCapacityService({
    targetPath,
    exists: existsSync,
    dirname,
    statfs: (path) => nodeStatfs(path, { bigint: true }) as Promise<StatfsResult>,
    thresholds,
    assertAdditionalCanCreate: () => getBtrfsHealthService().assertCanCreate(),
  })
}

let defaultService: DiskCapacityService | undefined

export function getDiskCapacityService(): DiskCapacityService {
  defaultService ??= createDefaultDiskCapacityService(tasksRoot(), getDiskCapacityThresholds())
  return defaultService
}

export function resetDiskCapacityServiceForTest(): void {
  defaultService = undefined
}

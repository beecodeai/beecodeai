import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { tasksRoot } from '../services/task-paths'

const execFileAsync = promisify(execFile)
const DEFAULT_WARNING_CHUNKS = 8
const DEFAULT_CRITICAL_CHUNKS = 4
const COMMAND_TIMEOUT_MS = 1_000

export interface BtrfsMetadataAccounting {
  totalBytes: number
  usedBytes: number
  mayUseBytes: number
  reservedBytes: number
  pinnedBytes: number
  readonlyBytes: number
  zoneUnusableBytes: number
  chunkSizeBytes: number
}

export interface BtrfsFilesystemUsage {
  metadataRatio: number
  deviceUnallocatedBytes: number
  deviceCount: number
  multipleProfiles: boolean
}

export interface BtrfsMeasuredHealth {
  status: 'ok' | 'warning' | 'critical'
  path: string
  metadataRunway: {
    chunks: number
    currentChunks: number
    expandableChunks: number
    chunkSizeBytes: number
    warningChunks: number
    criticalChunks: number
  }
}

export type BtrfsHealth =
  | BtrfsMeasuredHealth
  | { status: 'not_btrfs'; path: string; filesystemType: string }
  | { status: 'unavailable'; path: string; error: string }

export interface BtrfsHealthServiceOptions {
  targetPath: string
  resolveFilesystem: (path: string) => Promise<{ type: string; uuid: string; deviceCount?: number }>
  readAccounting: (uuid: string) => Promise<BtrfsMetadataAccounting>
  readUsage: (path: string) => Promise<BtrfsFilesystemUsage>
  warningChunks?: number
  criticalChunks?: number
  platform?: NodeJS.Platform
}

export interface BtrfsHealthService {
  read(): Promise<BtrfsHealth>
  assertCanCreate(): Promise<BtrfsHealth>
}

export class BtrfsMetadataInsufficientError extends Error {
  constructor(readonly health: BtrfsMeasuredHealth) {
    super(
      `BTRFS 元数据安全余量不足（剩余 ${health.metadataRunway.chunks.toFixed(1)} chunks），无法创建新的工作目录`,
    )
    this.name = 'BtrfsMetadataInsufficientError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseNonNegativeInteger(value: string, field: string): number {
  const parsed = Number(value.trim())
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`[btrfs-health] invalid ${field}: ${value.trim()}`)
  }
  return parsed
}

export function classifyMetadataRunway(
  chunks: number,
  warningChunks = DEFAULT_WARNING_CHUNKS,
  criticalChunks = DEFAULT_CRITICAL_CHUNKS,
): 'ok' | 'warning' | 'critical' {
  if (chunks < criticalChunks) return 'critical'
  if (chunks < warningChunks) return 'warning'
  return 'ok'
}

export function parseBtrfsFilesystemUsage(output: string): BtrfsFilesystemUsage {
  const ratioMatch = output.match(/^\s*Metadata ratio:\s*([0-9.]+)\s*$/m)
  const unallocatedMatch = output.match(/^\s*Device unallocated:\s*(\d+)\s*$/m)
  const profilesMatch = output.match(/^\s*Multiple profiles:\s*(yes|no)\s*$/m)
  const unallocatedSection = output.match(/^Unallocated:\s*\n([\s\S]*)$/m)?.[1] ?? ''
  const deviceCount = unallocatedSection
    .split('\n')
    .filter((line) => /^\s*\S+\s+\d+\s*$/.test(line)).length

  if (!ratioMatch || !unallocatedMatch || !profilesMatch) {
    throw new Error('[btrfs-health] incomplete btrfs filesystem usage output')
  }
  const metadataRatio = Number(ratioMatch[1])
  if (!Number.isFinite(metadataRatio) || metadataRatio <= 0) {
    throw new Error(`[btrfs-health] invalid metadata ratio: ${ratioMatch[1]}`)
  }
  return {
    metadataRatio,
    deviceUnallocatedBytes: parseNonNegativeInteger(
      unallocatedMatch[1],
      'device unallocated bytes',
    ),
    deviceCount,
    multipleProfiles: profilesMatch[1] === 'yes',
  }
}

export function createBtrfsHealthService(options: BtrfsHealthServiceOptions): BtrfsHealthService {
  const warningChunks = options.warningChunks ?? DEFAULT_WARNING_CHUNKS
  const criticalChunks = options.criticalChunks ?? DEFAULT_CRITICAL_CHUNKS

  async function read(): Promise<BtrfsHealth> {
    // btrfs 探测依赖 /usr/bin/findmnt、/usr/bin/btrfs 与 /sys/fs/btrfs，仅 Linux 可用。
    // 非 Linux 直接判定「非 btrfs」，避免落到 catch 变成 unavailable + 原始 ENOENT。
    if ((options.platform ?? process.platform) !== 'linux') {
      return { status: 'not_btrfs', path: options.targetPath, filesystemType: '' }
    }
    try {
      const filesystem = await options.resolveFilesystem(options.targetPath)
      if (filesystem.type !== 'btrfs')
        return { status: 'not_btrfs', path: options.targetPath, filesystemType: filesystem.type }
      if (!filesystem.uuid) {
        return { status: 'unavailable', path: options.targetPath, error: 'BTRFS UUID unavailable' }
      }

      const [accounting, usage] = await Promise.all([
        options.readAccounting(filesystem.uuid),
        options.readUsage(options.targetPath),
      ])
      if (usage.multipleProfiles) {
        return {
          status: 'unavailable',
          path: options.targetPath,
          error: 'multiple BTRFS metadata profiles are not supported',
        }
      }
      const deviceCount = filesystem.deviceCount ?? usage.deviceCount
      if (!deviceCount) {
        return {
          status: 'unavailable',
          path: options.targetPath,
          error: 'BTRFS device count unavailable',
        }
      }
      if (deviceCount !== 1) {
        return {
          status: 'unavailable',
          path: options.targetPath,
          error: 'multi-device BTRFS metadata runway is not supported',
        }
      }
      if (accounting.chunkSizeBytes <= 0) {
        throw new Error('[btrfs-health] metadata chunk size must be positive')
      }

      const currentAvailableBytes = Math.max(
        0,
        accounting.totalBytes -
          accounting.usedBytes -
          accounting.mayUseBytes -
          accounting.reservedBytes -
          accounting.pinnedBytes -
          accounting.readonlyBytes -
          accounting.zoneUnusableBytes,
      )
      const currentChunks = currentAvailableBytes / accounting.chunkSizeBytes
      const expandableChunks = Math.floor(
        usage.deviceUnallocatedBytes / (accounting.chunkSizeBytes * usage.metadataRatio),
      )
      const chunks = currentChunks + expandableChunks
      return {
        status: classifyMetadataRunway(chunks, warningChunks, criticalChunks),
        path: options.targetPath,
        metadataRunway: {
          chunks,
          currentChunks: currentChunks,
          expandableChunks: expandableChunks,
          chunkSizeBytes: accounting.chunkSizeBytes,
          warningChunks: warningChunks,
          criticalChunks: criticalChunks,
        },
      }
    } catch (error) {
      return { status: 'unavailable', path: options.targetPath, error: errorMessage(error) }
    }
  }

  return {
    read,
    async assertCanCreate(): Promise<BtrfsHealth> {
      const health = await read()
      if (health.status === 'critical') throw new BtrfsMetadataInsufficientError(health)
      return health
    },
  }
}

function findExistingAncestor(path: string): string {
  let current = path
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
  return current
}

async function defaultResolveFilesystem(
  path: string,
): Promise<{ type: string; uuid: string; deviceCount?: number }> {
  const target = findExistingAncestor(path)
  const { stdout } = await execFileAsync(
    '/usr/bin/findmnt',
    ['-n', '-o', 'FSTYPE,UUID', '-T', target],
    { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL' },
  )
  const [type = '', uuid = ''] = stdout.trim().split(/\s+/)
  if (!type) throw new Error('[btrfs-health] findmnt returned no filesystem')
  if (type !== 'btrfs' || !uuid) return { type, uuid }
  const devices = await readdir(join('/sys/fs/btrfs', uuid, 'devices'), { withFileTypes: true })
  return { type, uuid, deviceCount: devices.length }
}

async function defaultReadAccounting(uuid: string): Promise<BtrfsMetadataAccounting> {
  const base = join('/sys/fs/btrfs', uuid, 'allocation/metadata')
  const readNumber = async (name: string): Promise<number> =>
    parseNonNegativeInteger(await readFile(join(base, name), 'utf8'), name)
  const [
    totalBytes,
    usedBytes,
    mayUseBytes,
    reservedBytes,
    pinnedBytes,
    readonlyBytes,
    zoneUnusableBytes,
    chunkSizeBytes,
  ] = await Promise.all([
    readNumber('total_bytes'),
    readNumber('bytes_used'),
    readNumber('bytes_may_use'),
    readNumber('bytes_reserved'),
    readNumber('bytes_pinned'),
    readNumber('bytes_readonly'),
    readNumber('bytes_zone_unusable'),
    readNumber('chunk_size'),
  ])
  return {
    totalBytes,
    usedBytes,
    mayUseBytes,
    reservedBytes,
    pinnedBytes,
    readonlyBytes,
    zoneUnusableBytes,
    chunkSizeBytes,
  }
}

async function defaultReadUsage(path: string): Promise<BtrfsFilesystemUsage> {
  const target = findExistingAncestor(path)
  const { stdout } = await execFileAsync('/usr/bin/btrfs', ['filesystem', 'usage', '-b', target], {
    encoding: 'utf8',
    env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  return parseBtrfsFilesystemUsage(stdout)
}

let defaultService: BtrfsHealthService | undefined

export function getBtrfsHealthService(): BtrfsHealthService {
  defaultService ??= createBtrfsHealthService({
    targetPath: tasksRoot(),
    resolveFilesystem: defaultResolveFilesystem,
    readAccounting: defaultReadAccounting,
    readUsage: defaultReadUsage,
  })
  return defaultService
}

import { execFile } from 'node:child_process'
import { posix, relative } from 'node:path'
import { promisify } from 'node:util'
import { runSudoBtrfs } from '../services/btrfs-command'
import { tasksRoot as defaultTasksRoot } from '../services/task-paths'

const execFileAsync = promisify(execFile)
const COMMAND_TIMEOUT_MS = 1_000

export type BtrfsSubvolumeInventory =
  | { status: 'ok'; total: number; task: number; nested: number; expiredClosed: number }
  | { status: 'unavailable'; error: string }

export interface BtrfsSubvolumeInventoryServiceOptions {
  tasksRoot: string
  resolveLayout: (path: string) => Promise<{ mountTarget: string }>
  listSubvolumes: (mountTarget: string) => Promise<string[]>
}

export interface BtrfsSubvolumeInventoryService {
  read(expiredClosedTaskIds: ReadonlySet<number>): Promise<BtrfsSubvolumeInventory>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function parseBtrfsSubvolumePaths(output: string): string[] {
  const paths: string[] = []
  for (const line of output.split('\n')) {
    const match = line.match(/^ID\s+\d+\b.*\spath\s+(.+)$/)
    if (match) paths.push(match[1])
  }
  return paths
}

function taskTreePrefix(tasksRoot: string, layout: { mountTarget: string }): string {
  const relativePath = relative(layout.mountTarget, tasksRoot).split('\\').join('/')
  if (relativePath.startsWith('../') || relativePath === '..') {
    throw new Error('[btrfs-subvolumes] tasks root is outside its mount target')
  }
  if (!relativePath) return ''
  return posix.normalize(relativePath).replace(/^\/+|\/+$/g, '')
}

export function createBtrfsSubvolumeInventoryService(
  options: BtrfsSubvolumeInventoryServiceOptions,
): BtrfsSubvolumeInventoryService {
  return {
    async read(expiredClosedTaskIds): Promise<BtrfsSubvolumeInventory> {
      try {
        const layout = await options.resolveLayout(options.tasksRoot)
        const paths = await options.listSubvolumes(layout.mountTarget)
        const prefix = taskTreePrefix(options.tasksRoot, layout)
        const taskPrefix = prefix ? `${prefix}/` : ''
        let task = 0
        let nested = 0
        let expiredClosed = 0

        for (const path of paths) {
          if (!path.startsWith(taskPrefix)) continue
          const remainder = path.slice(taskPrefix.length)
          const segments = remainder.split('/').filter(Boolean)
          if (segments.length === 0) continue
          task += 1
          if (segments.length > 1) nested += 1
          else if (expiredClosedTaskIds.has(Number(segments[0]))) expiredClosed += 1
        }

        return {
          status: 'ok',
          total: paths.length,
          task,
          nested,
          expiredClosed: expiredClosed,
        }
      } catch (error) {
        return { status: 'unavailable', error: errorMessage(error) }
      }
    },
  }
}

async function defaultResolveLayout(path: string): Promise<{ mountTarget: string }> {
  const { stdout } = await execFileAsync('/usr/bin/findmnt', ['-n', '-o', 'TARGET', '-T', path], {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  const mountTarget = stdout.trim()
  if (!mountTarget) {
    throw new Error('[btrfs-subvolumes] findmnt returned no mount layout')
  }
  return { mountTarget }
}

async function defaultListSubvolumes(mountTarget: string): Promise<string[]> {
  const { stdout } = await runSudoBtrfs(['subvolume', 'list', mountTarget], {
    timeoutMs: COMMAND_TIMEOUT_MS,
  })
  return parseBtrfsSubvolumePaths(stdout)
}

let defaultService: BtrfsSubvolumeInventoryService | undefined

export function getBtrfsSubvolumeInventoryService(): BtrfsSubvolumeInventoryService {
  defaultService ??= createBtrfsSubvolumeInventoryService({
    tasksRoot: defaultTasksRoot(),
    resolveLayout: defaultResolveLayout,
    listSubvolumes: defaultListSubvolumes,
  })
  return defaultService
}

export function resetBtrfsSubvolumeInventoryServiceForTest(): void {
  defaultService = undefined
}

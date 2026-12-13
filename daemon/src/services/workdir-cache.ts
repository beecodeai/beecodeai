import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative } from 'node:path'
import { isDevEnv } from '../env-config'
import { type DiskCapacity, getDiskCapacityService } from '../resources/disk-capacity'
import { detectCoWSupport } from './cow-support'
import { CACHE_DIR, execFileAsync } from './exec-utils'
import {
  buildForeignCommandInvocation,
  coreutilPath,
  getRepoLoginEnvironment,
  runLoginShellCommand,
} from './login-shell'
import {
  loadWorkdirCacheConfigFromSource,
  resolveEntryPath,
  type WorkdirCacheConfig,
  type WorkdirCacheEntry,
} from './workdir-cache-config'
import { computeWorkdirCacheManifest, type WorkdirCacheManifest } from './workdir-cache-digest'

const WORKDIR_CACHE_TIMEOUT_MS = 180_000

export type PreparedWorkdirCache = {
  repoCacheRoot: string
  entries: WorkdirCacheEntry[]
}

function repoCacheRoot(repoId: number): string {
  return join(CACHE_DIR, 'repos', String(repoId))
}

export function getRepoSourceCachePath(repoId: number): string {
  if (!isDevEnv()) return join(CACHE_DIR, String(repoId))
  return join(repoCacheRoot(repoId), 'source')
}

export function getRepoWorkdirCachePath(repoId: number): string {
  return join(repoCacheRoot(repoId), 'workdir-cache')
}

export async function removeRepoWorkdirCache(repoId: number): Promise<void> {
  await rm(getRepoWorkdirCachePath(repoId), { recursive: true, force: true })
}

function safeJoin(base: string, relPath: string): string {
  const resolved = normalize(join(base, relPath))
  const rel = relative(base, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`workdir-cache output escapes destination: ${relPath}`)
  }
  return resolved
}

type CopyExecute = (file: string, args: string[]) => Promise<unknown>

export type WorkdirCacheCopyOptions = {
  assertCapacity?: (paths: string[]) => Promise<void>
}

export class WorkdirCacheCapacityError extends Error {
  constructor(
    readonly requiredBytes: number,
    readonly capacity: DiskCapacity,
  ) {
    super(`Workdir Cache requires ${requiredBytes} bytes without crossing the disk block threshold`)
    this.name = 'WorkdirCacheCapacityError'
  }
}

export function assertWorkdirCacheCopyCapacity(
  capacity: DiskCapacity,
  requiredBytes: number,
): void {
  const reserveBytes = capacity.totalBytes * ((100 - capacity.blockPercent) / 100)
  if (capacity.availableBytes - requiredBytes < reserveBytes) {
    throw new WorkdirCacheCapacityError(requiredBytes, capacity)
  }
}

/** Linux 用 GNU cp --reflink=auto；macOS APFS 用 clonefile（cp -c，不支持克隆时自动回退 copyfile）。 */
export function copyTreeArgs(platform: NodeJS.Platform, src: string, dst: string): string[] {
  if (platform === 'darwin') return ['-c', '-a', '--', src, dst]
  return ['--reflink=auto', '-a', '--', src, dst]
}

export async function copyTree(
  src: string,
  dst: string,
  execute: CopyExecute = execFileAsync,
): Promise<void> {
  await rm(dst, { recursive: true, force: true })
  await mkdir(dirname(dst), { recursive: true })
  const invocation = buildForeignCommandInvocation(
    process.platform,
    coreutilPath('cp'),
    copyTreeArgs(process.platform, src, dst),
  )
  await execute(invocation.executable, invocation.args)
}

/** 解析 du -s -k 的输出：GNU 与 BSD 的 -k 都是 1024-byte blocks，×1024 得字节。 */
export function parseAllocatedBytes(stdout: string): number {
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .reduce((total, line) => {
      const blocks = Number(line.split('\t', 1)[0])
      if (!Number.isSafeInteger(blocks) || blocks < 0) {
        throw new Error(`invalid allocated size from du: ${line}`)
      }
      return total + blocks * 1024
    }, 0)
}

async function allocatedBytes(paths: string[]): Promise<number> {
  if (paths.length === 0) return 0
  // -B1 是 GNU 专有语义；BSD du 会接受 -B 但静默按 512-byte blocks 输出。
  const invocation = buildForeignCommandInvocation(process.platform, coreutilPath('du'), [
    '-s',
    '-k',
    ...paths,
  ])
  const { stdout } = await execFileAsync(invocation.executable, invocation.args)
  return parseAllocatedBytes(stdout)
}

async function assertDefaultCopyCapacity(paths: string[]): Promise<void> {
  if (await detectCoWSupport()) return
  const requiredBytes = await allocatedBytes(paths)
  assertWorkdirCacheCopyCapacity(await getDiskCapacityService().read(), requiredBytes)
}

async function assertCopyCapacity(
  paths: string[],
  options?: WorkdirCacheCopyOptions,
): Promise<void> {
  await (options?.assertCapacity ?? assertDefaultCopyCapacity)(paths)
}

async function readManifest(entryRoot: string): Promise<WorkdirCacheManifest | null> {
  try {
    return JSON.parse(
      await readFile(join(entryRoot, 'manifest.json'), 'utf8'),
    ) as WorkdirCacheManifest
  } catch {
    return null
  }
}

async function recoverEntry(workdirCachePath: string, entryId: string): Promise<void> {
  const current = join(workdirCachePath, entryId)
  const building = join(workdirCachePath, '.building', entryId)
  const previous = join(workdirCachePath, '.previous', entryId)
  if (existsSync(current)) {
    await rm(building, { recursive: true, force: true })
    await rm(previous, { recursive: true, force: true })
    return
  }
  if (existsSync(previous)) {
    await mkdir(workdirCachePath, { recursive: true })
    await rename(previous, current)
  }
  await rm(building, { recursive: true, force: true })
}

async function publishEntry(
  workdirCachePath: string,
  entryId: string,
  stagedEntry: string,
): Promise<void> {
  const current = join(workdirCachePath, entryId)
  const previous = join(workdirCachePath, '.previous', entryId)
  await rm(previous, { recursive: true, force: true })
  await mkdir(join(workdirCachePath, '.previous'), { recursive: true })
  if (existsSync(current)) await rename(current, previous)
  await rename(stagedEntry, current)
  await rm(previous, { recursive: true, force: true })
}

async function buildEntry(
  repoId: number,
  sourcePath: string,
  workdirCachePath: string,
  entry: WorkdirCacheEntry,
  manifest: WorkdirCacheManifest,
): Promise<void> {
  const buildingRoot = join(workdirCachePath, '.building', entry.id)
  const buildWorkdir = join(buildingRoot, 'build')
  const stagedEntry = join(buildingRoot, 'entry')
  await rm(buildingRoot, { recursive: true, force: true })
  await mkdir(buildingRoot, { recursive: true })

  try {
    await copyTree(`${sourcePath}/.`, buildWorkdir)
    const commandCwd = join(buildWorkdir, entry.cwd)
    const environment = await getRepoLoginEnvironment(repoId, commandCwd)
    await runLoginShellCommand({
      cwd: commandCwd,
      command: entry.command,
      timeoutMs: WORKDIR_CACHE_TIMEOUT_MS,
      resolvedEnv: environment,
      label: 'beecodeai-workdir-cache',
    })
    const outputPaths = entry.outputs.map((output) => {
      const path = resolveEntryPath(buildWorkdir, entry, output)
      if (!existsSync(path) || !statSync(path).isDirectory()) {
        throw new Error(
          `workdir-cache output must be an existing directory: ${entry.cwd}/${output}`,
        )
      }
      return path
    })
    await assertCopyCapacity(outputPaths)
    await mkdir(join(stagedEntry, 'outputs'), { recursive: true })
    for (const [index, output] of entry.outputs.entries()) {
      await copyTree(outputPaths[index], join(stagedEntry, 'outputs', output))
    }
    await writeFile(join(stagedEntry, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    await publishEntry(workdirCachePath, entry.id, stagedEntry)
  } catch (error) {
    await rm(buildingRoot, { recursive: true, force: true })
    throw error
  }
  await rm(buildingRoot, { recursive: true, force: true })
}

async function ensureEntry(
  repoId: number,
  sourcePath: string,
  workdirCachePath: string,
  entry: WorkdirCacheEntry,
): Promise<void> {
  await recoverEntry(workdirCachePath, entry.id)
  const current = join(workdirCachePath, entry.id)
  const sourceCwd = join(sourcePath, entry.cwd)
  const environment = await getRepoLoginEnvironment(repoId, sourceCwd)
  const manifest = await computeWorkdirCacheManifest(sourcePath, entry, environment)
  const currentManifest = await readManifest(current)
  if (currentManifest?.digest === manifest.digest) return
  await buildEntry(repoId, sourcePath, workdirCachePath, entry, manifest)
}

export async function prepareWorkdirCache(
  repoId: number,
  sourcePath: string,
  allowRepoSetup: boolean,
  workdirCacheJson?: string | null,
): Promise<PreparedWorkdirCache | null> {
  // Workdir Cache 依赖 POSIX shell 与 cp/du；Windows 明确不支持（文案见 README/CLI）。
  if (process.platform === 'win32') return null
  if (!allowRepoSetup) return null
  const config = loadWorkdirCacheConfigFromSource(sourcePath, workdirCacheJson)
  if (!config) return null
  const workdirCachePath = getRepoWorkdirCachePath(repoId)
  await mkdir(workdirCachePath, { recursive: true })
  await ensureConfigEntries(repoId, sourcePath, workdirCachePath, config)
  return { repoCacheRoot: repoCacheRoot(repoId), entries: config.entries }
}

async function ensureConfigEntries(
  repoId: number,
  sourcePath: string,
  workdirCachePath: string,
  config: WorkdirCacheConfig,
): Promise<void> {
  for (const entry of config.entries) {
    const cwdPath = join(sourcePath, entry.cwd)
    if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
      throw new Error(`workdir-cache cwd must be an existing directory: ${entry.cwd}`)
    }
    try {
      await ensureEntry(repoId, sourcePath, workdirCachePath, entry)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`entry ${entry.id} failed: ${message}`)
    }
  }
}

export async function hydrateWorkdirCache(
  workdir: string,
  prepared: PreparedWorkdirCache | null,
  options?: WorkdirCacheCopyOptions,
): Promise<void> {
  if (!prepared) return
  const copies = prepared.entries.flatMap((entry) => {
    const entryRoot = join(prepared.repoCacheRoot, 'workdir-cache', entry.id)
    return entry.outputs.map((output) => ({
      src: join(entryRoot, 'outputs', output),
      dst: safeJoin(join(workdir, entry.cwd), output),
    }))
  })
  await assertCopyCapacity(
    copies.map(({ src }) => src),
    options,
  )
  for (const { src, dst } of copies) await copyTree(src, dst)
}

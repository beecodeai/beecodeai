import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, relative } from 'node:path'
import { promisify } from 'node:util'
import { isDevEnv } from '../env-config'
import { BIN_DIR, CACHE_DIR, execFileAsync } from './exec-utils'
import {
  loadWorkdirCacheConfig,
  resolveEntryPath,
  type WorkdirCacheConfig,
  type WorkdirCacheEntry,
} from './workdir-cache-config'
import { computeWorkdirCacheManifest, type WorkdirCacheManifest } from './workdir-cache-digest'

const execFilePromise = promisify(execFile)
const WORKDIR_CACHE_TIMEOUT_MS = 180_000

export type PreparedWorkdirCache = {
  repoCacheRoot: string
  entries: WorkdirCacheEntry[]
}

function repoCacheRoot(repoId: string): string {
  return join(CACHE_DIR, 'repos', repoId)
}

export function getRepoSourceCachePath(repoId: string): string {
  if (!isDevEnv()) return join(CACHE_DIR, repoId)
  return join(repoCacheRoot(repoId), 'source')
}

export function getRepoWorkdirCachePath(repoId: string): string {
  return join(repoCacheRoot(repoId), 'workdir-cache')
}

export async function removeRepoWorkdirCache(repoId: string): Promise<void> {
  if (!isDevEnv()) return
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

async function copyTree(src: string, dst: string): Promise<void> {
  await rm(dst, { recursive: true, force: true })
  await mkdir(dirname(dst), { recursive: true })
  try {
    await execFileAsync('cp', ['--reflink=always', '-a', src, dst])
  } catch {
    await cp(src, dst, { recursive: true, force: true, verbatimSymlinks: true })
  }
}

function makeControlledEnv(): NodeJS.ProcessEnv {
  return {
    BEECODEAI_ENV: process.env.BEECODEAI_ENV ?? 'dev',
    HOME: process.env.HOME ?? '',
    LANG: process.env.LANG ?? 'C.UTF-8',
    LC_ALL: process.env.LC_ALL ?? 'C.UTF-8',
    PATH: `${BIN_DIR}:${process.env.PATH ?? ''}`,
    npm_config_userconfig: '/dev/null',
  }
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
    await execFilePromise(
      '/usr/bin/bash',
      ['-euo', 'pipefail', '-c', entry.command, 'beecodeai-workdir-cache'],
      {
        cwd: join(buildWorkdir, entry.cwd),
        env: makeControlledEnv(),
        timeout: WORKDIR_CACHE_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024,
      },
    )
    await mkdir(join(stagedEntry, 'outputs'), { recursive: true })
    for (const output of entry.outputs) {
      const src = resolveEntryPath(buildWorkdir, entry, output)
      if (!existsSync(src) || !statSync(src).isDirectory()) {
        throw new Error(
          `workdir-cache output must be an existing directory: ${entry.cwd}/${output}`,
        )
      }
      await copyTree(src, join(stagedEntry, 'outputs', output))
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
  sourcePath: string,
  workdirCachePath: string,
  entry: WorkdirCacheEntry,
): Promise<void> {
  await recoverEntry(workdirCachePath, entry.id)
  const current = join(workdirCachePath, entry.id)
  const manifest = await computeWorkdirCacheManifest(sourcePath, entry)
  const currentManifest = await readManifest(current)
  if (currentManifest?.digest === manifest.digest) return
  await buildEntry(sourcePath, workdirCachePath, entry, manifest)
}

export async function prepareWorkdirCache(
  repoId: string,
  sourcePath: string,
  allowRepoSetup: boolean,
): Promise<PreparedWorkdirCache | null> {
  if (!isDevEnv() || !allowRepoSetup) return null
  const config = loadWorkdirCacheConfig(sourcePath)
  if (!config) return null
  const workdirCachePath = getRepoWorkdirCachePath(repoId)
  await mkdir(workdirCachePath, { recursive: true })
  await ensureConfigEntries(repoId, sourcePath, workdirCachePath, config)
  return { repoCacheRoot: repoCacheRoot(repoId), entries: config.entries }
}

async function ensureConfigEntries(
  _repoId: string,
  sourcePath: string,
  workdirCachePath: string,
  config: WorkdirCacheConfig,
): Promise<void> {
  for (const entry of config.entries) {
    const cwdPath = join(sourcePath, entry.cwd)
    if (!existsSync(cwdPath) || !statSync(cwdPath).isDirectory()) {
      throw new Error(`workdir-cache cwd must be an existing directory: ${entry.cwd}`)
    }
    await ensureEntry(sourcePath, workdirCachePath, entry)
  }
}

export async function hydrateWorkdirCache(
  workdir: string,
  prepared: PreparedWorkdirCache | null,
): Promise<void> {
  if (!prepared) return
  for (const entry of prepared.entries) {
    const entryRoot = join(prepared.repoCacheRoot, 'workdir-cache', entry.id)
    for (const output of entry.outputs) {
      const src = join(entryRoot, 'outputs', output)
      const dst = safeJoin(join(workdir, entry.cwd), output)
      await copyTree(src, dst)
    }
  }
}

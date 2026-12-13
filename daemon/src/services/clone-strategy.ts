/**
 * Git clone 性能优化策略
 *
 * 三级自动降级：CoW 复制 → 引用克隆 → 完整克隆。
 * 使用临时目录 + fs.rename 原子替换，避免降级时 workdir 污染。
 */

import { existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { detectCoWSupport } from './cow-support'
import { execFileAsync, validateGitUrl, WORKDIR_CLONE_TIMEOUT_MS } from './exec-utils'
import { ensureRepoCached, withRepoLock } from './git-cache'
import { runGitCommand } from './git-command'
import { buildForeignCommandInvocation, coreutilPath } from './login-shell'
import { hydrateWorkdirCache, prepareWorkdirCache } from './workdir-cache'

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && 'code' in e
}

export async function replaceWorkdir(
  src: string,
  dst: string,
  ops: { rename?: typeof rename } = {},
): Promise<void> {
  const doRename = ops.rename ?? rename
  try {
    await doRename(src, dst)
  } catch (e: unknown) {
    // POSIX 覆盖非空目录是 ENOTEMPTY；Windows 的 MoveFileEx(MOVEFILE_REPLACE_EXISTING)
    // 不允许覆盖已存在目录，返回 EPERM。两者都先移除目标再重试。
    if (!isErrnoException(e) || !existsSync(dst)) throw e
    await rm(dst, { recursive: true, force: true })
    await doRename(src, dst)
  }
}

async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

async function gitCloneToDir(repoId: number, args: string[], cwd: string): Promise<void> {
  await runGitCommand(args, { cwd, repoId, timeoutMs: WORKDIR_CLONE_TIMEOUT_MS })
}

/** macOS APFS 用 clonefile（cp -c）；Linux 用 GNU reflink。 */
export function cowCloneArgs(
  platform: NodeJS.Platform,
  cachePath: string,
  tmpWorkdir: string,
): string[] {
  if (platform === 'darwin') return ['-c', '-a', '--', `${cachePath}/.`, tmpWorkdir]
  return ['--reflink=always', '-r', `${cachePath}/.`, tmpWorkdir]
}

async function cloneWithCoW(cachePath: string, tmpWorkdir: string): Promise<boolean> {
  try {
    await cleanupDir(tmpWorkdir)
    const invocation = buildForeignCommandInvocation(
      process.platform,
      coreutilPath('cp'),
      cowCloneArgs(process.platform, cachePath, tmpWorkdir),
    )
    await execFileAsync(invocation.executable, invocation.args)
    return true
  } catch {
    console.error('[clone-strategy] CoW clone failed')
    return false
  }
}

async function cloneWithReference(
  repoId: number,
  cachePath: string,
  gitUrl: string,
  branch: string,
  tmpWorkdir: string,
): Promise<boolean> {
  try {
    await cleanupDir(tmpWorkdir)
    await mkdir(tmpWorkdir, { recursive: true })
    // 使用 -- 分隔选项和参数，防止 URL 被解析为命令行选项
    await gitCloneToDir(
      repoId,
      [
        'clone',
        '--reference',
        cachePath,
        '--dissociate',
        '--single-branch',
        '--branch',
        branch,
        '--',
        gitUrl,
        '.',
      ],
      tmpWorkdir,
    )
    return true
  } catch {
    console.error('[clone-strategy] Reference clone failed')
    return false
  }
}

async function cloneFull(
  repoId: number,
  gitUrl: string,
  branch: string,
  tmpWorkdir: string,
): Promise<void> {
  await cleanupDir(tmpWorkdir)
  await mkdir(tmpWorkdir, { recursive: true })
  // 使用 -- 分隔选项和参数，防止 URL 被解析为命令行选项
  await gitCloneToDir(
    repoId,
    ['clone', '--single-branch', '--branch', branch, '--', gitUrl, '.'],
    tmpWorkdir,
  )
}

async function cloneSourceToTemp(
  repoId: number,
  cachePath: string,
  gitUrl: string,
  branch: string,
  tmpWorkdir: string,
): Promise<void> {
  if (await detectCoWSupport()) {
    if (await cloneWithCoW(cachePath, tmpWorkdir)) return
    console.error('[clone-strategy] Falling back to reference clone')
  }

  if (await cloneWithReference(repoId, cachePath, gitUrl, branch, tmpWorkdir)) return
  console.error('[clone-strategy] Falling back to full clone')

  await cloneFull(repoId, gitUrl, branch, tmpWorkdir)
}

function formatWorkdirCacheWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `Workdir Cache failed, skipped cache outputs and started with source-only workdir: ${message}`
}

/**
 * 将基准仓库克隆到工作目录。
 * 三级自动降级：CoW → 引用 → 完整。
 */
export async function cloneToWorkdir(
  workdir: string,
  repoId: number,
  cachePath: string,
  gitUrl: string,
  branch: string,
  preparedCache: Awaited<ReturnType<typeof prepareWorkdirCache>> = null,
): Promise<string | undefined> {
  const tmpWorkdir = `${workdir}.tmp`
  await cloneSourceToTemp(repoId, cachePath, gitUrl, branch, tmpWorkdir)

  if (preparedCache) {
    try {
      await hydrateWorkdirCache(tmpWorkdir, preparedCache)
    } catch (error) {
      const warning = formatWorkdirCacheWarning(error)
      console.error('[clone-strategy] Workdir cache hydration failed; using source-only workdir')
      await cloneSourceToTemp(repoId, cachePath, gitUrl, branch, tmpWorkdir)
      await replaceWorkdir(tmpWorkdir, workdir)
      return warning
    }
  }

  await replaceWorkdir(tmpWorkdir, workdir)
  return undefined
}

/**
 * 优化的克隆入口。
 * 整个过程在 repoId 维度的锁内执行，保证并发安全。
 */
export async function cloneRepoOptimized(
  workdir: string,
  repoId: number,
  gitUrl: string,
  branch: string,
  allowRepoSetup = false,
  workdirCacheJson?: string | null,
): Promise<string | undefined> {
  // Layer 2: 主要防线，校验 gitUrl 安全性
  const urlError = validateGitUrl(gitUrl)
  if (urlError) {
    throw new Error(urlError)
  }

  return withRepoLock(repoId, async () => {
    const warnings: string[] = []
    try {
      const { cachePath, warning } = await ensureRepoCached(repoId, gitUrl, branch)
      if (warning) warnings.push(warning)

      let preparedCache: Awaited<ReturnType<typeof prepareWorkdirCache>> = null
      try {
        preparedCache = await prepareWorkdirCache(
          repoId,
          cachePath,
          allowRepoSetup,
          workdirCacheJson,
        )
      } catch (error) {
        warnings.push(formatWorkdirCacheWarning(error))
      }

      const hydrateWarning = await cloneToWorkdir(
        workdir,
        repoId,
        cachePath,
        gitUrl,
        branch,
        preparedCache,
      )
      if (hydrateWarning) warnings.push(hydrateWarning)
      return warnings.length > 0 ? warnings.join('\n') : undefined
    } catch (error) {
      // 克隆中途失败时，已累积的 warning（如 cache 失败）不能随异常一起丢弃。
      if (warnings.length > 0) {
        console.warn(`[workdir] Repo ${repoId} warnings before failure: ${warnings.join(' | ')}`)
      }
      throw error
    }
  })
}

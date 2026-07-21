/**
 * Git clone 性能优化策略
 *
 * 三级自动降级：CoW 复制 → 引用克隆 → 完整克隆。
 * 使用临时目录 + fs.rename 原子替换，避免降级时 workdir 污染。
 */

import { writeFileSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CACHE_DIR, execFileAsync, validateGitUrl, WORKDIR_CLONE_TIMEOUT_MS } from './exec-utils'
import { ensureRepoCached, withRepoLock } from './git-cache'
import { resolveRealGit } from './real-bin'
import { hydrateWorkdirCache, prepareWorkdirCache } from './workdir-cache'

let cowSupported: boolean | null = null

export async function detectCoWSupport(): Promise<boolean> {
  if (cowSupported !== null) return cowSupported

  await mkdir(CACHE_DIR, { recursive: true })

  const testFile = join(CACHE_DIR, '.cow-test')
  const copyFile = `${testFile}.copy`
  try {
    writeFileSync(testFile, '')
    await execFileAsync('cp', ['--reflink=always', testFile, copyFile])
    cowSupported = true
  } catch {
    cowSupported = false
  } finally {
    // 清理测试文件（忽略错误）
    await rm(testFile, { force: true }).catch(() => undefined)
    await rm(copyFile, { force: true }).catch(() => undefined)
  }

  return cowSupported
}

function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && 'code' in e
}

export async function replaceWorkdir(src: string, dst: string): Promise<void> {
  try {
    await rename(src, dst)
  } catch (e: unknown) {
    if (isErrnoException(e) && e.code === 'ENOTEMPTY') {
      await rm(dst, { recursive: true, force: true })
      await rename(src, dst)
    } else {
      throw e
    }
  }
}

async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

async function gitCloneToDir(args: string[], cwd: string): Promise<void> {
  await execFileAsync(resolveRealGit(), args, { cwd, timeout: WORKDIR_CLONE_TIMEOUT_MS })
}

async function cloneWithCoW(cachePath: string, tmpWorkdir: string): Promise<boolean> {
  try {
    await cleanupDir(tmpWorkdir)
    await execFileAsync('cp', ['--reflink=always', '-r', `${cachePath}/.`, tmpWorkdir])
    return true
  } catch (err) {
    console.error('[clone-strategy] CoW failed:', err instanceof Error ? err.message : String(err))
    return false
  }
}

async function cloneWithReference(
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
      [
        'clone',
        '--reference',
        cachePath,
        '--dissociate',
        '--single-branch',
        '--branch',
        branch,
        '--',
        cachePath,
        '.',
      ],
      tmpWorkdir,
    )
    await gitCloneToDir(['remote', 'set-url', 'origin', gitUrl], tmpWorkdir)
    return true
  } catch (err) {
    console.error(
      '[clone-strategy] Reference clone failed:',
      err instanceof Error ? err.message : String(err),
    )
    return false
  }
}

async function cloneFull(
  cachePath: string,
  gitUrl: string,
  branch: string,
  tmpWorkdir: string,
): Promise<void> {
  await cleanupDir(tmpWorkdir)
  await mkdir(tmpWorkdir, { recursive: true })
  // 使用 -- 分隔选项和参数，防止 URL 被解析为命令行选项
  await gitCloneToDir(
    ['clone', '--single-branch', '--branch', branch, '--', cachePath, '.'],
    tmpWorkdir,
  )
  await gitCloneToDir(['remote', 'set-url', 'origin', gitUrl], tmpWorkdir)
}

/**
 * 将基准仓库克隆到工作目录。
 * 三级自动降级：CoW → 引用 → 完整。
 */
export async function cloneToWorkdir(
  workdir: string,
  cachePath: string,
  gitUrl: string,
  branch: string,
): Promise<void> {
  const tmpWorkdir = `${workdir}.tmp`

  if (await detectCoWSupport()) {
    if (await cloneWithCoW(cachePath, tmpWorkdir)) {
      await replaceWorkdir(tmpWorkdir, workdir)
      return
    }
    console.error('[clone-strategy] Falling back to reference clone')
  }

  if (await cloneWithReference(cachePath, gitUrl, branch, tmpWorkdir)) {
    await replaceWorkdir(tmpWorkdir, workdir)
    return
  }
  console.error('[clone-strategy] Falling back to full clone')

  await cloneFull(cachePath, gitUrl, branch, tmpWorkdir)
  await replaceWorkdir(tmpWorkdir, workdir)
}

/**
 * 优化的克隆入口。
 * 整个过程在 repo_id 维度的锁内执行，保证并发安全。
 */
export async function cloneRepoOptimized(
  workdir: string,
  repoId: string,
  gitUrl: string,
  branch: string,
  allowRepoSetup = false,
): Promise<string | undefined> {
  // Layer 2: 主要防线，校验 git_url 安全性
  const urlError = validateGitUrl(gitUrl)
  if (urlError) {
    throw new Error(urlError)
  }

  return withRepoLock(repoId, async () => {
    const { cachePath, warning } = await ensureRepoCached(repoId, gitUrl, branch)
    const preparedCache = await prepareWorkdirCache(repoId, cachePath, allowRepoSetup)
    await cloneToWorkdir(workdir, cachePath, gitUrl, branch)
    await hydrateWorkdirCache(workdir, preparedCache)
    return warning
  })
}

// Windows 桌面构建的「共享编译目录」引导：缓存路径、跨工作区锁与 mtime 刷新。
//
// 跨模块只走子进程 CLI：deploy/cargo-cache.mjs 提供 --paths 与 run-locked，本模块不 import 它。
// 锁必须横跨「刷新 mtime → 编译 → 复制产物」：不在锁里就经 run-locked 重入父脚本自身，
// 父进程持锁直到子进程退出，锁不会在中途释放。
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const cargoCacheCli = fileURLToPath(
  new URL('../../../deploy/cargo-cache.mjs', import.meta.url),
)
export const repositoryRootForCache = fileURLToPath(new URL('../../..', import.meta.url))

/** 共享缓存目录（由 deploy 的 CLI 给出，保证与 deploy 构建同一份路径）。 */
export function cachePaths() {
  return JSON.parse(
    execFileSync(process.execPath, [cargoCacheCli, '--paths'], {
      encoding: 'utf8',
      cwd: repositoryRootForCache,
    }),
  )
}

/** 未持锁时经 deploy 的 run-locked 重入本脚本；已持锁则返回，让调用方继续跑构建。 */
export function ensureBuildLock(scriptPath, argv) {
  if (process.env.BEECODEAI_BUILD_LOCK_HELD === '1') return
  const { buildLock } = cachePaths()
  const reentered = spawnSync(
    process.execPath,
    [
      cargoCacheCli,
      'run-locked',
      '--lock',
      buildLock,
      '--refresh-mtimes-root',
      repositoryRootForCache,
      '--',
      process.execPath,
      scriptPath,
      ...argv,
    ],
    { stdio: 'inherit', cwd: repositoryRootForCache },
  )
  process.exit(reentered.status ?? 1)
}

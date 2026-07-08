/**
 * resolveRealBin — 用 which 查真实二进制路径，排除 wrapper 所在的 BIN_DIR
 *
 * daemon/bin 里放了 git/gh/glab/mcporter 的 guard wrapper；wrapper 需要拿到
 * “真实”二进制来 exec，daemon 自身调 git 也复用同一解析，避免命中 wrapper 递归。
 *
 * 做法：从 PATH 目录里剔除 realpath(BIN_DIR)，再把剩余 PATH 交给 which 查找。
 * 不自己遍历找 candidate，不依赖 PATH 顺序。
 */
import { realpathSync } from 'node:fs'
import { delimiter } from 'node:path'
import which from 'which'
import { BIN_DIR } from './exec-utils'

/** realpath 失败（路径不存在等）时退回原值，保证过滤不因坏路径抛错 */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * 查找工具的真实可执行路径（排除 BIN_DIR wrapper）。
 *
 * @param tool - 工具名（git/gh/glab/mcporter…）
 * @param opts.binDir - 要排除的 wrapper 目录，默认项目 BIN_DIR
 * @param opts.pathEnv - 搜索用 PATH，默认 process.env.PATH
 * @returns 真实二进制绝对路径；找不到返回 null
 */
export function resolveRealBin(
  tool: string,
  opts: { binDir?: string; pathEnv?: string } = {},
): string | null {
  const binReal = safeRealpath(opts.binDir ?? BIN_DIR)
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
  const dirs = pathEnv.split(delimiter).filter((d) => d.length > 0 && safeRealpath(d) !== binReal)

  return which.sync(tool, { path: dirs.join(delimiter), nothrow: true }) || null
}

/**
 * daemon 自身调用 git 用的真实路径（缓存）。
 *
 * daemon 主进程 PATH 含 BIN_DIR（见 index.ts），若直接 execFile('git') 会命中
 * wrapper。这里解析出真实 git 绝对路径，让 daemon 自身的 clone/fetch 等绕开 wrapper。
 * 解析不到时退回 'git'（依赖调用方 PATH，最坏经 wrapper 放行安全操作）。
 */
let cachedRealGit: string | undefined
export function resolveRealGit(): string {
  if (cachedRealGit === undefined) {
    cachedRealGit = resolveRealBin('git') ?? 'git'
  }
  return cachedRealGit
}

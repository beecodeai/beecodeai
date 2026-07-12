/**
 * resolveRealBin — 用 which 查真实二进制路径，排除所有 beecodeai guard wrapper
 *
 * daemon/bin 里放了 git/gh/glab/mcporter 的 guard wrapper；wrapper 需要拿到
 * “真实”二进制来 exec，daemon 自身调 git 也复用同一解析，避免命中 wrapper 递归。
 *
 * 原实现只排除当前 BIN_DIR。当 PATH 中存在多个 daemon 实例的 bin/ 目录时，
 * which 可能返回另一个实例的 guard wrapper，导致递归 loop。
 *
 * 现改为：which.sync 逐次查找 → 命中即检查是否为 guard wrapper →
 * 是则排除该目录继续搜 → 直到找到真实二进制或合法脚本。
 *
 * isGuardWrapper 通过读候选文件前 8KB，查找 sentinel “beecodeai internal guard”，
 * 不依赖目录名、不误杀合法脚本（gh/glab 等可能本身是脚本）。
 */
import { closeSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { delimiter, dirname } from 'node:path'
import which from 'which'
import { BIN_DIR } from './exec-utils'

const SENTINEL = Buffer.from('beecodeai internal guard')

/** realpath 失败（路径不存在等）时退回原值，保证过滤不因坏路径抛错 */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** 检查候选文件是否为 beecodeai guard wrapper（读前 8KB 找 sentinel） */
function isGuardWrapper(path: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(8192)
    const n = readSync(fd, buf, 0, 8192, 0)
    return buf.subarray(0, n).indexOf(SENTINEL) !== -1
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 去重 PATH 目录（用 realpath 做 key，保留首次出现顺序） */
function dedupePath(dirs: string[]): string[] {
  const seen = new Set<string>()
  return dirs.filter((d) => {
    const r = safeRealpath(d)
    if (seen.has(r)) return false
    seen.add(r)
    return true
  })
}

/**
 * 查找工具的真实可执行路径（排除所有 beecodeai guard wrapper）。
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
  const allDirs = pathEnv.split(delimiter).filter((d) => d.length > 0)

  const excluded = new Set<string>([binReal])
  const dirs = dedupePath(allDirs)

  while (true) {
    const filteredPath = dirs.filter((d) => !excluded.has(safeRealpath(d))).join(delimiter)

    // 所有目录都被排除 → 不调 which.sync（空 path 可能退化查 CWD）
    if (filteredPath.length === 0) return null

    const candidate = which.sync(tool, {
      path: filteredPath,
      nothrow: true,
    })
    if (!candidate) return null

    if (!isGuardWrapper(candidate)) {
      return candidate
    }

    // 是 guard wrapper → 排除其所在目录，继续
    excluded.add(safeRealpath(dirname(candidate)))
  }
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

/** 供 bash wrapper 快速路径使用的工具列表 */
const CACHED_TOOLS = ['git', 'gh', 'glab', 'mcporter'] as const

/**
 * 将 resolveRealBin 的结果写入 bin/.real-{tool} 缓存文件，供 bash wrapper 快速路径读取。
 *
 * wrapper 启动时直接 `cat bin/.real-git` 拿到真实路径并 exec，全程无 Node.js 开销。
 * 写入失败不抛异常（非致命），wrapper 侧缓存缺失时 exit 127 报错。
 *
 * @param opts.binDir - 缓存文件写入目录，默认 BIN_DIR
 * @param opts.pathEnv - 查找真实二进制用的 PATH，默认 process.env.PATH
 */
export function writeRealBinCache(opts: { binDir?: string; pathEnv?: string } = {}): void {
  const dir = opts.binDir ?? BIN_DIR
  for (const tool of CACHED_TOOLS) {
    const real = resolveRealBin(tool, { binDir: dir, pathEnv: opts.pathEnv })
    if (!real) continue
    try {
      writeFileSync(`${dir}/.real-${tool}`, `${real}\n`)
    } catch {
      // 非致命：wrapper 缓存缺失时 exit 127 显式报错
    }
  }
}

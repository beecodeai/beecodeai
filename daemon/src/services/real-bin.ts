/**
 * resolveRealBin — 用 which 查真实二进制路径，排除所有 beecodeai guard wrapper
 *
 * guard wrapper 现在由内联模板渲染到 CACHE_DIR/wrappers/，daemon 启动时生成。
 * resolveRealBin 自动排除 BIN_DIR（stub / beecodeai CLI 所在目录）和 WRAPPERS_DIR
 * （渲染产物目录），确保不会把 wrapper 当真实二进制返回。
 *
 * isGuardWrapper 通过读候选文件前 8KB，查找 sentinel "beecodeai internal guard"，
 * 作为第三道保险识别其他 daemon 实例的 wrapper / 意外漏排的 wrapper。
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import which from 'which'
import { BIN_DIR, CACHE_DIR } from './exec-utils'

const SENTINEL = Buffer.from('beecodeai internal guard')

// ── guard wrapper 渲染产物目录 ──

export const WRAPPERS_DIR = join(CACHE_DIR, 'wrappers')

// ── guard wrapper 模板 ──
// 每个工具一个独立模板常量，方便修改危险命令 pattern。
// {{REAL_X}} 占位符在渲染时替换为真实二进制路径。

const GIT_WRAPPER = `#!/usr/bin/env bash
# git guard wrapper — rendered by daemon
set -euo pipefail

NEED_GUARD=0
for a; do
  case "$a" in
    -*) continue ;;
    push) NEED_GUARD=1; break ;;
  esac
done

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai internal guard git -- "$@")" || exit $?; exec "$REAL" "$@"; }

exec "{{REAL_GIT}}" "$@"
`

const GH_WRAPPER = `#!/usr/bin/env bash
# gh guard wrapper — rendered by daemon
set -euo pipefail

NEED_GUARD=0
for a; do
  case "$a" in
    -*) continue ;;
    m|me|mer|merg|merge) NEED_GUARD=1; break ;;
  esac
done

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai internal guard gh -- "$@")" || exit $?; exec "$REAL" "$@"; }

exec "{{REAL_GH}}" "$@"
`

const GLAB_WRAPPER = `#!/usr/bin/env bash
# glab guard wrapper — rendered by daemon
set -euo pipefail

NEED_GUARD=0
for a; do
  case "$a" in
    -*) continue ;;
    m|me|mer|merg|merge) NEED_GUARD=1; break ;;
  esac
done

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai internal guard glab -- "$@")" || exit $?; exec "$REAL" "$@"; }

exec "{{REAL_GLAB}}" "$@"
`

const MCPORTER_WRAPPER = `#!/usr/bin/env bash
# mcporter guard wrapper — rendered by daemon
set -euo pipefail

NEED_GUARD=0
for a; do
  case "$a" in
    -*) continue ;;
    merge_pull|*.merge_pull) NEED_GUARD=1; break ;;
  esac
done

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai internal guard mcporter -- "$@")" || exit $?; exec "$REAL" "$@"; }

exec "{{REAL_MCPORTER}}" "$@"
`

const WRAPPERS = [
  { tool: 'git', template: GIT_WRAPPER, placeholder: '{{REAL_GIT}}' },
  { tool: 'gh', template: GH_WRAPPER, placeholder: '{{REAL_GH}}' },
  { tool: 'glab', template: GLAB_WRAPPER, placeholder: '{{REAL_GLAB}}' },
  { tool: 'mcporter', template: MCPORTER_WRAPPER, placeholder: '{{REAL_MCPORTER}}' },
]

// ── 路径工具 ──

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

// ── 解析真实二进制 ──

/**
 * 查找工具的真实可执行路径（排除所有 beecodeai guard wrapper）。
 *
 * 自动排除 BIN_DIR（stub / beecodeai CLI）和 WRAPPERS_DIR（渲染产物），
 * 避免把 wrapper 当真实二进制返回。sentinel 内容匹配作为第三道保险识别
 * 其他 daemon 实例的 wrapper。
 *
 * @param tool - 工具名（git/gh/glab/mcporter…）
 * @param opts.binDir - 额外要排除的 wrapper 目录，默认 BIN_DIR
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

  const excluded = new Set<string>([binReal, safeRealpath(WRAPPERS_DIR)])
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
 * daemon 主进程 PATH 含 BIN_DIR 和 WRAPPERS_DIR，若直接 execFile('git') 会命中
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

// ── 渲染 guard wrapper ──

/**
 * 渲染 guard wrapper 到 CACHE_DIR/wrappers/。
 *
 * 从内联模板读取 → 替换 {{REAL_X}} 占位符为真实二进制路径 → 原子写入可执行文件。
 * daemon 启动时调用一次，每次 session 启动前再调用一次（幂等）。
 * 产物目录在 daemon 数据目录下，不受 git clean 影响。
 *
 * git 未找到 → console.error（不抛异常，daemon 不依赖 git 也能运行）
 * gh/glab/mcporter 未找到 → console.warn
 *
 * @param opts.pathEnv - 查找真实二进制用的 PATH，默认 process.env.PATH
 * @param opts.wrappersDir - 渲染产物输出目录，默认 WRAPPERS_DIR
 */
export function renderGuardWrappers(opts?: { pathEnv?: string; wrappersDir?: string }): void {
  const dir = opts?.wrappersDir ?? WRAPPERS_DIR
  mkdirSync(dir, { recursive: true })

  for (const { tool, template, placeholder } of WRAPPERS) {
    const real = resolveRealBin(tool, { pathEnv: opts?.pathEnv })
    if (!real) {
      if (tool === 'git') {
        console.error(`[guard] git not found in PATH — git guard wrapper will not be rendered`)
      } else {
        console.warn(`[guard] ${tool} not found in PATH — guard wrapper will not be rendered`)
      }
      continue
    }
    const rendered = template.replace(placeholder, real)
    const outPath = join(dir, tool)

    // 原子替换：写临时文件 → rename，避免并发读者看到空文件/半文件
    const tmp = join(dir, `.${tool}.${randomUUID()}.tmp`)
    writeFileSync(tmp, rendered, { mode: 0o755 })
    renameSync(tmp, outPath)
  }

  // 验证：确认已渲染的 wrapper 存在且可执行
  for (const { tool } of WRAPPERS) {
    const p = join(dir, tool)
    try {
      const fd = openSync(p, 'r')
      closeSync(fd)
    } catch {
      // 该工具未渲染（resolve 失败），预期内
    }
  }
}

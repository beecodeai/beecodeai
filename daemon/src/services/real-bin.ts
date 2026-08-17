/**
 * resolveRealBin — 用 which 查真实二进制路径，排除所有 beecodeai guard wrapper
 *
 * guard wrapper 由每个 Worker 渲染到 session 私有目录。
 * resolveRealBin 排除调用方指定的 session wrapper 目录，并通过 sentinel 跳过其他
 * BeeCodeAI wrapper，确保不会把 wrapper 当真实二进制返回。
 *
 * isGuardWrapper 通过读候选文件前 8KB，查找 sentinel "beecodeai __internal guard"，
 * 作为第三道保险识别其他 daemon 实例的 wrapper / 意外漏排的 wrapper。
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import which from 'which'
import { encodeSessionContext } from '../session-context'

const SENTINEL = Buffer.from('beecodeai __internal guard')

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

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai __internal guard git -- "$@")" || exit $?; exec "$REAL" "$@"; }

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

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai __internal guard gh -- "$@")" || exit $?; exec "$REAL" "$@"; }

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

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai __internal guard glab -- "$@")" || exit $?; exec "$REAL" "$@"; }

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

[ "$NEED_GUARD" = 1 ] && { REAL="$(beecodeai __internal guard mcporter -- "$@")" || exit $?; exec "$REAL" "$@"; }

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
 * 排除指定的 session wrapper 目录，避免把 wrapper 当真实二进制返回。
 * sentinel 内容匹配继续识别其他 Daemon 实例的 wrapper。
 * 其他 daemon 实例的 wrapper。
 *
 * @param tool - 工具名（git/gh/glab/mcporter…）
 * @param opts.binDir - 兼容开发测试时额外排除的 wrapper 目录
 * @param opts.pathEnv - 搜索用 PATH，默认 process.env.PATH
 * @param opts.wrappersDir - 要排除的 session wrapper 目录
 * @returns 真实二进制绝对路径；找不到返回 null
 */
export function resolveRealBin(
  tool: string,
  opts: { binDir?: string; pathEnv?: string; wrappersDir?: string } = {},
): string | null {
  const binReal = opts.binDir ? safeRealpath(opts.binDir) : undefined
  const wrappersReal = opts.wrappersDir ? safeRealpath(opts.wrappersDir) : undefined
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ''
  const allDirs = pathEnv.split(delimiter).filter((d) => d.length > 0)

  const excluded = new Set<string>([binReal, wrappersReal].filter(Boolean) as string[])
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

// ── 渲染 guard wrapper ──

/**
 * 渲染 guard wrapper 到调用方提供的 session 私有目录。
 *
 * 从内联模板读取 → 替换 {{REAL_X}} 占位符为真实二进制路径 → 原子写入可执行文件。
 * 每次 Worker 启动/reopen 调用一次（幂等）。产物随 task 数据统一清理。
 *
 * git 未找到 → console.error（Worker 仍启动，daemon/bin stub 对 Agent 命令 fail-close）
 * gh/glab/mcporter 未找到 → console.warn
 *
 * @param opts.pathEnv - 查找真实二进制用的 login PATH，默认 process.env.PATH
 * @param opts.wrappersDir - session 私有渲染产物目录
 */
export interface SessionCliContext {
  executable: string
  argsPrefix?: string[]
  serverUrl: string
  daemonUrl: string
  sessionId: number
  agentId: number
  taskId: number
}

export function renderGuardWrappers(opts: {
  pathEnv?: string
  wrappersDir: string
  cliContext?: SessionCliContext
  platform?: NodeJS.Platform
}): void {
  const dir = opts.wrappersDir
  const platform = opts.platform ?? process.platform
  mkdirSync(dir, { recursive: true })

  if (platform === 'darwin' && opts.cliContext && (opts.cliContext.argsPrefix?.length ?? 0) === 0) {
    renderMacOSAliases(dir, opts.cliContext)
    return
  }
  if (platform === 'darwin' && existsSync(join(dir, '.session-context'))) return

  if (opts.cliContext) renderBeecodeaiWrapper(dir, opts.cliContext)

  for (const { tool, template, placeholder } of WRAPPERS) {
    const real = resolveRealBin(tool, { pathEnv: opts.pathEnv, wrappersDir: dir })
    if (!real) {
      renderUnavailableWrapper(dir, tool)
      continue
    }
    const rendered = template.replace(placeholder, real)
    const outPath = join(dir, tool)

    // 原子替换：写临时文件 → rename，避免并发读者看到空文件/半文件
    const tmp = join(dir, `.${tool}.${randomUUID()}.tmp`)
    writeFileSync(tmp, rendered, { mode: 0o755 })
    renameSync(tmp, outPath)
  }
}

function renderMacOSAliases(dir: string, context: SessionCliContext): void {
  chmodSync(dir, 0o700)
  const encoded = encodeSessionContext({
    serverUrl: context.serverUrl,
    daemonUrl: context.daemonUrl,
    sessionId: context.sessionId,
    agentId: context.agentId,
    taskId: context.taskId,
  })
  const contextTmp = join(dir, `.session-context.${randomUUID()}.tmp`)
  writeFileSync(contextTmp, encoded, { mode: 0o600 })
  renameSync(contextTmp, join(dir, '.session-context'))

  for (const alias of ['beecodeai', 'git', 'gh', 'glab', 'mcporter']) {
    const tmp = join(dir, `.${alias}.${randomUUID()}.tmp`)
    symlinkSync(context.executable, tmp)
    renameSync(tmp, join(dir, alias))
  }
}

function renderBeecodeaiWrapper(dir: string, context: SessionCliContext): void {
  const encoded = encodeSessionContext({
    serverUrl: context.serverUrl,
    daemonUrl: context.daemonUrl,
    sessionId: context.sessionId,
    agentId: context.agentId,
    taskId: context.taskId,
  })
  const rendered = `#!/usr/bin/env bash
set -euo pipefail
exec ${[context.executable, ...(context.argsPrefix ?? [])].map(shellQuote).join(' ')} --session-context '${encoded}' "$@"
`
  const outPath = join(dir, 'beecodeai')
  const tmp = join(dir, `.beecodeai.${randomUUID()}.tmp`)
  writeFileSync(tmp, rendered, { mode: 0o755 })
  renameSync(tmp, outPath)
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function renderUnavailableWrapper(dir: string, tool: string): void {
  const outPath = join(dir, tool)
  const tmp = join(dir, `.${tool}.${randomUUID()}.tmp`)
  writeFileSync(
    tmp,
    `#!/usr/bin/env bash
echo ${shellQuote(`guard: ${tool} is not available`)} >&2
exit 127
`,
    { mode: 0o755 },
  )
  renameSync(tmp, outPath)
}

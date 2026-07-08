/**
 * command-guard-git — git push 危险检测（纯函数）
 *
 * 覆盖：force push / 主分支 refspec / 裸 push 主干直推 / --all/--mirror。
 * 均属无条件拦截（needsStageAuth=false），不涉及 stage 授权。
 *
 * 由 command-guard.ts 的 checkArgv 分发调用；类型经 type-only import 引入，
 * 无运行时循环依赖。
 */
import { isAbsolute, join } from 'node:path'
import type { CheckDeps, DangerResult } from './command-guard'

/** 主分支名列表（不含 dev，避免误伤特性分支） */
export const GIT_MAIN_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'master',
  'develop',
  'release',
  'releases',
  'prod',
  'production',
  'staging',
  'trunk',
  'live',
])

/** git 相关拦截原因文案 */
const GIT_REASONS = {
  forcePushToMain: (branch: string) =>
    `禁止 force push 到主分支（${branch}）。主分支只接受 PR/MR 合并，请在特性分支上操作。`,
  forcePushNoTarget: '禁止 force push（未指定目标分支，无法校验）。如有必要请联系 Boss 手动操作。',
  mainBranchPush: (branch: string) =>
    `禁止直接 push 到主分支（${branch}）。主分支只接受 PR/MR 合并，请在特性分支上操作。`,
  bareMainPush:
    '禁止在主分支上直接 git push（无法证明目标为特性分支）。请切到特性分支，主分支只接受 PR/MR 合并。',
  pushAll: '禁止 git push --all/--mirror（会连同主分支一起推送）。请显式 push 特性分支。',
} as const

function deny(reason: string): DangerResult {
  return { danger: true, needsStageAuth: false, reason }
}

function safe(): DangerResult {
  return { danger: false, needsStageAuth: false }
}

/** force flag 检测：-f、--force*、以及含 f 的短选项 cluster（-uf/-fu） */
export function isForceFlag(token: string): boolean {
  if (token === '--force' || token.startsWith('--force-')) return true
  // 短选项 cluster（形如 -uf）含 f
  if (/^-[A-Za-z]+$/.test(token) && token.includes('f')) return true
  return false
}

/** 检测 token 是否命中主分支 refspec（refs/heads/、+、冒号 refspec、release/* glob）。 */
export function isMainBranchRefspec(token: string): boolean {
  const refspec = token.startsWith('+') ? token.slice(1) : token
  if (refspec.startsWith('release/')) return true

  const stripped = refspec.replace(/^refs\/heads\//, '')
  if (GIT_MAIN_BRANCHES.has(stripped)) return true

  const colonIdx = stripped.indexOf(':')
  if (colonIdx >= 0) {
    const dst = stripped.slice(colonIdx + 1).replace(/^refs\/heads\//, '')
    if (GIT_MAIN_BRANCHES.has(dst) || dst.startsWith('release/')) return true
  }
  return false
}

const GIT_BOOL_GLOBAL_OPTS = new Set([
  '--bare',
  '--glob-pathspecs',
  '--html-path',
  '--icase-pathspecs',
  '--info-path',
  '--list-cmds',
  '--literal-pathspecs',
  '--man-path',
  '--no-optional-locks',
  '--no-pager',
  '--no-replace-objects',
  '--noglob-pathspecs',
  '--paginate',
  '--version',
])

function isBoolGlobalOpt(t: string): boolean {
  if (GIT_BOOL_GLOBAL_OPTS.has(t)) return true
  if (t.startsWith('--no-')) return GIT_BOOL_GLOBAL_OPTS.has(`--${t.slice(5)}`)
  return false
}

/** git 全局解析结果：子命令下标 + `-C` 叠加后的 effective cwd（相对调用方 cwd） */
interface GitGlobal {
  subIdx: number
  /** `-C` 目标目录（多次叠加后）；未指定为 undefined */
  cwd?: string
}

/**
 * 跳过 git 全局选项定位子命令，并收集 `-C <path>` 叠加后的 effective cwd。
 *
 * `-C` 语义：多次给出时后续非绝对路径相对前一个叠加，绝对路径重置。
 */
function parseGitGlobal(argv: string[]): GitGlobal {
  let i = 0
  let cwd: string | undefined
  while (i < argv.length) {
    const t = argv[i]
    if (t === '-C') {
      const p = argv[i + 1]
      if (p !== undefined) {
        cwd = cwd === undefined || isAbsolute(p) ? p : join(cwd, p)
      }
      i += 2
      continue
    }
    if (t === '-c') {
      i += 2
      continue
    }
    if (t.startsWith('--') && t.includes('=')) {
      i++
      continue
    }
    if (isBoolGlobalOpt(t)) {
      i++
      continue
    }
    if (t.startsWith('--')) {
      // 未知长选项：保守当带参数，跳 2（fail-safe）
      i += 2
      continue
    }
    if (t === '--') {
      i++
      break
    }
    if (t.startsWith('-')) {
      i++
      continue
    }
    break
  }
  return { subIdx: i, cwd }
}

/** refspec 是否解析到"当前分支"（裸 HEAD / @，无冒号），需查当前分支判定 */
function resolvesToCurrentBranch(refspec: string): boolean {
  const stripped = refspec.startsWith('+') ? refspec.slice(1) : refspec
  return !stripped.includes(':') && (stripped === 'HEAD' || stripped === '@')
}

function checkGitPush(args: string[], deps: CheckDeps, cwd?: string): DangerResult {
  // --all / --mirror：会连主分支一起推，无法证明非主分支 → 拦
  if (args.includes('--all') || args.includes('--mirror')) {
    return deny(GIT_REASONS.pushAll)
  }

  const hasForce = args.some(isForceFlag)

  // 主分支 refspec → 无条件拦
  for (const arg of args) {
    if (!arg.startsWith('-') && isMainBranchRefspec(arg)) {
      return deny(hasForce ? GIT_REASONS.forcePushToMain(arg) : GIT_REASONS.mainBranchPush(arg))
    }
  }

  const nonFlag = args.filter((a) => !a.startsWith('-'))
  const refspecs = nonFlag.slice(1) // 第一个非 flag 视为 remote

  if (hasForce) {
    if (refspecs.length === 0) return deny(GIT_REASONS.forcePushNoTarget)
    // 裸 HEAD / @ 解析到当前分支（可能是 main）→ 保守拦
    if (refspecs.some(resolvesToCurrentBranch)) {
      return deny(GIT_REASONS.forcePushNoTarget)
    }
    return safe() // refspec 均已通过主分支校验
  }

  // 无 force：裸 push（无 refspec）或含裸 HEAD/@ refspec → 解析到当前分支，
  // 证明非主分支才放行（detached/非 git/失败 → fail-closed 拦）
  // 注意：用 `-C` 生效的 cwd 查分支，否则 -C 指向其它仓库时会误判。
  if (refspecs.length === 0 || refspecs.some(resolvesToCurrentBranch)) {
    const branch = deps.currentBranch?.(cwd) ?? null
    if (branch === null || isMainBranchRefspec(branch)) {
      return deny(GIT_REASONS.bareMainPush)
    }
    return safe()
  }

  // 有显式非主分支 refspec → 放行
  return safe()
}

/**
 * 检测 git argv 是否危险（仅 push 子命令有拦截规则）。
 *
 * @param argv - git 之后的参数（不含 'git'）
 * @param deps - I/O 注入（currentBranch 用于裸 push 判定，接收 `-C` 生效 cwd）
 */
export function checkGitArgv(argv: string[], deps: CheckDeps): DangerResult {
  const { subIdx, cwd } = parseGitGlobal(argv)
  if (argv[subIdx] !== 'push') return safe()
  return checkGitPush(argv.slice(subIdx + 1), deps, cwd)
}

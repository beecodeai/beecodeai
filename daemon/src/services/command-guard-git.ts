/**
 * command-guard-git — git push 危险检测（纯函数）
 *
 * 目标：拦主干直推（push 主分支 / 裸 push 到主干 / force 到主干 / --all/--mirror），
 * 放行正常特性分支 push。
 *
 * 判定策略：
 * - 显式 refspec（`origin feat/x`、`HEAD:feat/x`、`:feat/x`、`--delete feat/x`）→ 静态判目标端。
 * - 裸 `git push` / `git push <remote>` / `HEAD` / `@` → 目标由 git 配置（push.default/
 *   upstream/remote.push）决定，无法静态判定 → 交给注入的 resolvePushTargets（真实 git
 *   `@{push}` + `remote.<remote>.push`）解析目标分支，本模块只判断是否主干。
 * - 拿不到目标 → fail-closed。
 *
 * 类型经 type-only import 引入，无运行时循环依赖。
 */
import type { CheckDeps, DangerResult } from './command-guard'

/** 主分支名列表（不含 dev，避免误伤特性分支） */
export const GIT_MAIN_BRANCHES: ReadonlySet<string> = new Set([
  'main',
  'master',
  'develop',
  'developer',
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
  mainRefspec: (branch: string) =>
    `禁止 push 到主分支（${branch}）。主分支只接受 PR/MR 合并，请在特性分支上操作。`,
  pushAll: '禁止 git push --all/--mirror（会连同主分支一起推送）。请显式 push 特性分支。',
  bareUnresolved:
    '禁止该 git push：无法确认目标分支是否为主分支。请显式 push 特性分支，例如 git push origin HEAD:<feature-branch>。',
  bareMain: (branch: string) =>
    `禁止 git push：解析到目标为主分支（${branch}）。请在特性分支上操作，主分支只接受 PR/MR 合并。`,
} as const

function deny(reason: string): DangerResult {
  return { danger: true, needsStageAuth: false, reason }
}

function safe(): DangerResult {
  return { danger: false, needsStageAuth: false }
}

/**
 * 判定分支名/refspec 目标端是否命中主分支。
 *
 * 处理：+ 前缀、refs/heads/ 前缀、release/* glob、冒号 refspec（取目标端）。
 */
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

/** refspec 是否为裸 HEAD / @（无冒号，解析到当前分支的 push 目标，需 git 解析） */
function isBareHeadOrAt(refspec: string): boolean {
  const s = refspec.startsWith('+') ? refspec.slice(1) : refspec
  return !s.includes(':') && (s === 'HEAD' || s === '@')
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

/** 跳过 git 全局选项，返回子命令下标（全局选项本身作为 globalArgs 透传给真实 git） */
function locateGitSubcommand(argv: string[]): number {
  let i = 0
  while (i < argv.length) {
    const t = argv[i]
    // 带一个参数的全局选项：-c/-C/--git-dir/--work-tree（空格形式）
    if (t === '-c' || t === '-C' || t === '--git-dir' || t === '--work-tree') {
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
  return i
}

function checkGitPush(globalArgs: string[], args: string[], deps: CheckDeps): DangerResult {
  // --all / --mirror：会连主分支一起推 → 拦
  if (args.includes('--all') || args.includes('--mirror')) {
    return deny(GIT_REASONS.pushAll)
  }

  // 任意主分支 refspec（位置无关，含 --delete main / :main / HEAD:main）→ 无条件拦
  for (const arg of args) {
    if (!arg.startsWith('-') && isMainBranchRefspec(arg)) {
      return deny(GIT_REASONS.mainRefspec(arg))
    }
  }

  const nonFlag = args.filter((a) => !a.startsWith('-'))
  const remote = nonFlag[0] // 第一个非 flag 视为 remote（可能 undefined）
  const refspecs = nonFlag.slice(1)

  // 需要 git 解析目标的情形：无显式 refspec（裸 push / 只写 remote）或含裸 HEAD/@
  const hasHeadRefspec = refspecs.some(isBareHeadOrAt)
  const needsResolution = refspecs.length === 0 || hasHeadRefspec
  if (!needsResolution) {
    // 全是显式非主干 refspec（主分支已在上面排除）→ 放行
    return safe()
  }

  // HEAD/@ 命令行 refspec：目标就是当前分支，忽略 remote.push/@{push}（命令行覆盖配置）；
  // 无 refspec 的裸 push / 只写 remote：按 remote.push / @{push} 解析。
  const mode = hasHeadRefspec ? 'current-branch-refspec' : 'remote-default'
  const targets = deps.resolvePushTargets?.({ globalArgs, remote, mode }) ?? null
  if (targets === null || targets.length === 0) {
    return deny(GIT_REASONS.bareUnresolved)
  }
  for (const t of targets) {
    if (isMainBranchRefspec(t)) return deny(GIT_REASONS.bareMain(t))
  }
  return safe()
}

/**
 * 检测 git argv 是否危险（仅 push 子命令有拦截规则）。
 *
 * @param argv - git 之后的参数（不含 'git'）
 * @param deps - I/O 注入（resolvePushTargets 用于裸 push 目标解析）
 */
export function checkGitArgv(argv: string[], deps: CheckDeps): DangerResult {
  const subIdx = locateGitSubcommand(argv)
  if (argv[subIdx] !== 'push') return safe()
  const globalArgs = argv.slice(0, subIdx)
  return checkGitPush(globalArgs, argv.slice(subIdx + 1), deps)
}

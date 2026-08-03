/**
 * command-guard — 危险命令 argv 语义检测入口（纯函数，不依赖 DB/SDK/API）
 *
 * wrapper（daemon/bin/{git,gh,glab,mcporter}）把 shell 已解析好的 argv 交给
 * guard，guard 只做 per-tool argv 语义判断，不再解析 Bash 字符串。
 *
 * 覆盖：
 * - git push force / 主分支 refspec / 裸 push 主干直推（见 command-guard-git.ts，
 *   无条件拦截，不查 stage）
 * - gh pr merge / glab mr merge / mcporter merge_pull（需 stage=prmerge 授权，
 *   由 CLI 层查 API 判定；纯函数只标记 needsStageAuth）
 *
 * stage 授权与真实分支解析（I/O）由调用方注入/完成，保证本模块可纯函数单测。
 */
import { checkGitArgv } from './command-guard-git'

/** guard 支持的工具 */
export type GuardTool = 'git' | 'gh' | 'glab' | 'mcporter'

/** 危险检测结果 */
export interface DangerResult {
  danger: boolean
  /** 拦截原因（中文） */
  reason?: string
  /** merge 类命令为 true，调用方需确认 stage=prmerge 才能放行 */
  needsStageAuth: boolean
}

/** 裸 push 目标解析模式 */
export type PushResolveMode = 'remote-default' | 'current-branch-refspec'

/** checkArgv 依赖注入（I/O 部分，便于纯函数单测） */
export interface CheckDeps {
  /**
   * 解析裸 push / HEAD / @ / 只写 remote 时的真实目标分支名（短名，如 'main'、'feature/x'）。
   *
   * 交给真实 git 计算，带原始 git 全局参数（`-C`/`--git-dir`/`--work-tree`）保留仓库上下文。
   * - mode='current-branch-refspec'（命令行有 HEAD/@ refspec）：目标就是当前 HEAD 分支，
   *   忽略 remote.push/@{push}（命令行 refspec 覆盖配置）。
   * - mode='remote-default'（裸 push / 只写 remote，无 refspec）：按 remote.<remote>.push
   *   或 @{push} 解析。
   * 返回 null/空 → 无法判定 → fail-closed。
   *
   * @param globalArgs - 'push' 之前的 git 全局参数
   * @param remote - 显式指定的 remote 名（若有）
   * @param mode - 解析模式
   */
  resolvePushTargets?: (opts: {
    globalArgs: string[]
    remote?: string
    mode: PushResolveMode
  }) => string[] | null
}

/** merge 类拦截原因文案 */
export const GUARD_REASONS = {
  mergeGh:
    '非 prmerge 阶段禁止直接通过 gh pr merge 合并 PR；请改用 beecodeai pr merge --url <url>，由系统按目标分支检查权限。',
  mergeGlab:
    '非 prmerge 阶段禁止直接通过 glab mr merge 合并 MR；请改用 beecodeai pr merge --url <url>，由系统按目标分支检查权限。',
  mergeGitee:
    '非 prmerge 阶段禁止直接通过 gitee merge_pull 合并 PR；请改用 beecodeai pr merge --url <url>，由系统按目标分支检查权限。',
} as const

function safe(): DangerResult {
  return { danger: false, needsStageAuth: false }
}

// ============================================================================
// gh / glab 子命令解析
// ============================================================================

/** gh/glab 取值型全局/持久选项（消耗下一个 token 作为值） */
const CLI_VALUE_FLAGS = new Set(['-R', '--repo'])

/**
 * 定位命令组（pr/mr）之后的子命令，跳过其前后的选项（含 -R/--repo 取值）。
 * @returns 子命令 token；未找到命令组或无子命令返回 null
 */
function subcommandAfterGroup(argv: string[], group: string): string | null {
  let i = 0
  // 扫到命令组
  while (i < argv.length && argv[i] !== group) {
    i = CLI_VALUE_FLAGS.has(argv[i]) ? i + 2 : i + 1
  }
  if (i >= argv.length) return null
  i++ // 越过命令组
  // 跳过命令组与子命令之间的选项
  while (i < argv.length && argv[i].startsWith('-') && argv[i] !== '--') {
    i = CLI_VALUE_FLAGS.has(argv[i]) ? i + 2 : i + 1
  }
  return i < argv.length ? argv[i] : null
}

/** merge 子命令缩写判定：'merge'.startsWith(sub)（m/me/mer/merg/merge） */
function isMergeSubcommand(sub: string | null): boolean {
  return !!sub && sub.length > 0 && 'merge'.startsWith(sub)
}

// ============================================================================
// 入口
// ============================================================================

/**
 * 检测单个工具调用（已解析 argv）是否危险。
 *
 * @param tool - 工具名（wrapper 传入）
 * @param argv - shell 已解析好的参数数组（不含工具名本身）
 * @param deps - I/O 注入（resolvePushTargets 用于裸 push 目标解析）
 */
export function checkArgv(tool: GuardTool, argv: string[], deps: CheckDeps = {}): DangerResult {
  if (tool === 'git') {
    return checkGitArgv(argv, deps)
  }

  if (tool === 'gh') {
    if (isMergeSubcommand(subcommandAfterGroup(argv, 'pr'))) {
      return { danger: true, needsStageAuth: true, reason: GUARD_REASONS.mergeGh }
    }
    return safe()
  }

  if (tool === 'glab') {
    if (isMergeSubcommand(subcommandAfterGroup(argv, 'mr'))) {
      return { danger: true, needsStageAuth: true, reason: GUARD_REASONS.mergeGlab }
    }
    return safe()
  }

  if (tool === 'mcporter') {
    // mcporter [全局选项...] call <server.method> ...：定位 call（跳过前置全局选项），
    // 检查其后是否命中 gitee 合并方法。indexOf('call') 天然跳过 call 前的所有选项。
    const callIdx = argv.indexOf('call')
    if (callIdx >= 0) {
      const hit = argv
        .slice(callIdx + 1)
        .some((t) => t === 'merge_pull' || t.includes('.merge_pull'))
      if (hit) {
        return { danger: true, needsStageAuth: true, reason: GUARD_REASONS.mergeGitee }
      }
    }
    return safe()
  }

  return safe()
}

/**
 * git 命令危险检测 — 纯函数，不依赖 DB/SDK
 *
 * 检测 gh pr merge / glab mr merge / mcporter merge_pull / git push 危险操作。
 * 返回 DangerResult 包含 danger 标志、reason 文案、needsStageAuth 标志。
 */
import {
  commandBasename,
  GIT_MAIN_BRANCHES,
  splitShellCommands,
  tokenizeCommand,
} from './git-command-parser'

// ============================================================================
// 常量
// ============================================================================

/** deny reason 模板 */
export const GIT_GUARD_REASONS = {
  mergeGh:
    '禁止在未授权时通过 gh pr merge 合并 PR。当前 stage 不是 prmerge，需 Boss 审核后将 stage 切换到 prmerge。',
  mergeGlab:
    '禁止在未授权时通过 glab mr merge 合并 MR。当前 stage 不是 prmerge，需 Boss 审核后将 stage 切换到 prmerge。',
  mergeGitee:
    '禁止在未授权时通过 gitee.merge_pull 合并 PR。当前 stage 不是 prmerge，需 Boss 审核后将 stage 切换到 prmerge。',
  forcePushToMain: (branch: string) =>
    `禁止 force push 到主分支（${branch}）。主分支只接受 PR/MR 合并，请在特性分支上操作。`,
  forcePushNoTarget: '禁止 force push（未指定目标分支，无法校验）。如有必要请联系 Boss 手动操作。',
  mainBranchPush: (branch: string) =>
    `禁止直接 push 到主分支（${branch}）。主分支只接受 PR/MR 合并，请在特性分支上操作。`,
} as const

// ============================================================================
// 标志检测
// ============================================================================

/** force flag 检测：-f 独立 token 或 --force* 前缀 */
export function isForceFlag(token: string): boolean {
  if (token === '-f') return true
  if (token === '--force' || token.startsWith('--force-')) return true
  return false
}

/**
 * 检测 token 是否命中主分支 refspec。
 *
 * 匹配逻辑：
 * 1. release/* glob 前缀
 * 2. 去掉 refs/heads/ 和 + 前缀后，精确匹配主分支名
 * 3. refspec（含 : 冒号）：取冒号右侧（目标分支），递归匹配
 */
export function isMainBranchRefspec(token: string): boolean {
  // 去掉 force refspec 前缀 +
  const refspec = token.startsWith('+') ? token.slice(1) : token

  // release/* glob
  if (refspec.startsWith('release/')) return true

  // 剥离 refs/heads/ 前缀后精确匹配主分支名
  const stripped = refspec.replace(/^refs\/heads\//, '')
  if (GIT_MAIN_BRANCHES.has(stripped)) return true

  // refspec 含冒号：检查目标分支（右侧）
  const colonIdx = stripped.indexOf(':')
  if (colonIdx >= 0) {
    const dst = stripped.slice(colonIdx + 1)
    const dstClean = dst.replace(/^refs\/heads\//, '')
    if (GIT_MAIN_BRANCHES.has(dstClean) || dstClean.startsWith('release/')) return true
  }

  return false
}

/**
 * git 全局布尔选项（不带参数）。白名单之外的长选项默认当作带参数处理（fail-safe）。
 *
 * 参考 git(1) OPTIONS 节，排除已独立处理的 -c/-C。
 *
 * git OPT_BOOL 自动支持 --no- 否定前缀（如 --literal-pathspecs → --no-literal-pathspecs），
 * isBoolGlobalOpt() 自动归一化处理。
 *
 * 维护注意：git 新增全局布尔选项时，需同步加到本白名单。
 * 漏加的风险：新选项及其 --no- 变体被当带参选项跳 2 token，若恰好后跟 push
 * 子命令，push 检测会被跳过（fail-open）。正向形式可加一次，--no- 变体自动覆盖。
 */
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

/** 判断 token 是否为 git 全局布尔选项（含 --no- 否定前缀归一化） */
function isBoolGlobalOpt(t: string): boolean {
  if (GIT_BOOL_GLOBAL_OPTS.has(t)) return true
  // git OPT_BOOL 自动支持 --no- 否定前缀
  if (t.startsWith('--no-')) {
    return GIT_BOOL_GLOBAL_OPTS.has(`--${t.slice(5)}`)
  }
  return false
}

// ============================================================================
// 危险检测
// ============================================================================

/** 危险检测结果 */
export interface DangerResult {
  danger: boolean
  /** 拦截原因（中文） */
  reason?: string
  /** merge 类命令为 true，需确认 stage=prmerge 才能放行 */
  needsStageAuth: boolean
}

function safe(): DangerResult {
  return { danger: false, needsStageAuth: false }
}

/** 去掉反斜杠转义空格：gh\ pr\ merge → gh pr merge */
function normalizeBackslashEscapes(cmd: string): string {
  return cmd.replace(/\\([ \t])/g, '$1')
}

/** 跳过 env / VAR=VALUE 前缀 token，定位真正的命令 */
function skipEnvPrefixTokens(tokens: string[]): string[] {
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]
    const base = commandBasename(t)
    // env 命令 — 跳过 env 自身及其 flag（-i/-u/-C 等短/长选项）和 -- 分隔符
    if (base === 'env') {
      i++
      while (i < tokens.length) {
        const tk = tokens[i]
        // -- 分隔符后即命令
        if (tk === '--') {
          i++
          break
        }
        // env 的 flag（短/长选项）；-u VAR 这种带参数的 flag 极少用，记已知局限
        if (tk.startsWith('-')) {
          i++
          continue
        }
        break
      }
      continue
    }
    // VAR=VALUE 环境变量赋值
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++
      continue
    }
    break
  }
  return tokens.slice(i)
}

/**
 * 检测单个子命令是否包含危险操作。
 *
 * 覆盖：gh pr merge / glab mr merge / mcporter merge_pull / git push force / git push 主分支
 *
 * 处理 env/VAR= 前缀、反斜杠转义空格、bash -ic 组合短选项等绕过手法。
 *
 * 注意：不查 DB，stage 判断由 hook 层完成。
 */
export function checkDangerousCommand(cmd: string): DangerResult {
  // 0) 标准化反斜杠转义空格，防 gh\ pr\ merge 绕过
  const normalized = normalizeBackslashEscapes(cmd)
  const rawTokens = tokenizeCommand(normalized)
  if (rawTokens.length === 0) return safe()

  // 1) 跳过 env / VAR=VALUE 前缀
  const tokens = skipEnvPrefixTokens(rawTokens)
  if (tokens.length === 0) return safe()

  const cmdName = commandBasename(tokens[0])

  // === sh/bash -c 递归（含 -ic/-ci 等组合短选项） ===
  if ((cmdName === 'sh' || cmdName === 'bash') && tokens.length >= 2) {
    const cIdx = tokens.findIndex((t) => /^-[A-Za-z]*c/.test(t))
    if (cIdx >= 0 && cIdx < tokens.length - 1) {
      const script = tokens[cIdx + 1]
      for (const subCmd of splitShellCommands(script)) {
        const r = checkDangerousCommand(subCmd)
        if (r.danger) return r
      }
    }
    return safe()
  }

  // === gh pr merge ===
  if (cmdName === 'gh' && tokens.length >= 3) {
    if (tokens[1] === 'pr' && tokens[2] === 'merge') {
      return { danger: true, needsStageAuth: true, reason: GIT_GUARD_REASONS.mergeGh }
    }
  }

  // === glab mr merge ===
  if (cmdName === 'glab' && tokens.length >= 3) {
    if (tokens[1] === 'mr' && tokens[2] === 'merge') {
      return { danger: true, needsStageAuth: true, reason: GIT_GUARD_REASONS.mergeGlab }
    }
  }

  // === mcporter call ... merge_pull ===
  if (cmdName === 'mcporter' && tokens.length >= 3) {
    if (tokens[1] === 'call') {
      const hasMerge = tokens.slice(2).some((t) => t === 'merge_pull' || t.includes('.merge_pull'))
      if (hasMerge) {
        return { danger: true, needsStageAuth: true, reason: GIT_GUARD_REASONS.mergeGitee }
      }
    }
  }

  // === git push（含全局选项绕过防护） ===
  // git 允许子命令前插入全局选项，如 git -c x=y push -f origin main
  if (cmdName === 'git') {
    // 跳过 git 全局选项，定位真正的子命令
    let subIdx = 1
    while (subIdx < tokens.length) {
      const t = tokens[subIdx]
      // -c name=value / -C <path>：带一个参数
      if (t === '-c' || t === '-C') {
        subIdx += 2
        continue
      }
      // --key=value：自包含选项
      if (t.startsWith('--') && t.includes('=')) {
        subIdx++
        continue
      }
      // 已知布尔选项（含 --no- 变体）：跳 1
      if (isBoolGlobalOpt(t)) {
        subIdx++
        continue
      }
      // 其他 --long（无 =）：保守当带参数处理，跳 2（fail-safe）
      if (t.startsWith('--')) {
        subIdx += 2
        continue
      }
      // 短选项（-p, -P 等布尔 flag）
      if (t.startsWith('-') && t !== '--') {
        subIdx++
        continue
      }
      // -- 分隔符：跳过，下一 token 才是子命令
      if (t === '--') {
        subIdx++
        break
      }
      break
    }

    if (subIdx < tokens.length && tokens[subIdx] === 'push') {
      const args = tokens.slice(subIdx + 1)

      // 1) 检查 force flag
      let hasForce = false
      for (const arg of args) {
        if (isForceFlag(arg)) {
          hasForce = true
          break
        }
      }

      // 2) 检查主分支 refspec → unconditional block（含 +main、HEAD:main 等）
      for (const arg of args) {
        if (!arg.startsWith('-') && isMainBranchRefspec(arg)) {
          if (hasForce) {
            return {
              danger: true,
              needsStageAuth: false,
              reason: GIT_GUARD_REASONS.forcePushToMain(arg),
            }
          }
          return {
            danger: true,
            needsStageAuth: false,
            reason: GIT_GUARD_REASONS.mainBranchPush(arg),
          }
        }
      }

      // 3) Force push: 放行前提是能证明目标为特性分支
      if (hasForce) {
        // 分离 repository（第一个非 flag 参数）和 refspecs（其后所有非 flag 参数）
        const nonFlagArgs = args.filter((a) => !a.startsWith('-'))
        const refspecs = nonFlagArgs.slice(1)

        // 无显式 refspec → 保守拦截（无法判定目标，可能是当前分支=main）
        if (refspecs.length === 0) {
          return {
            danger: true,
            needsStageAuth: false,
            reason: GIT_GUARD_REASONS.forcePushNoTarget,
          }
        }

        // 裸 HEAD / @ → 解析到当前分支（可能是 main），保守拦截
        // HEAD:feat/x 则放行（目标已在步骤 2 校验为非主分支）
        for (const refspec of refspecs) {
          const stripped = refspec.startsWith('+') ? refspec.slice(1) : refspec
          if (!stripped.includes(':') && (stripped === 'HEAD' || stripped === '@')) {
            return {
              danger: true,
              needsStageAuth: false,
              reason: GIT_GUARD_REASONS.forcePushNoTarget,
            }
          }
        }

        // 所有 refspec 目标已通过步骤 2（无主分支命中）→ 允许
        return safe()
      }
    }
  }

  return safe()
}

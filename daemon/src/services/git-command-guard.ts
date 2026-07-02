/**
 * PreToolUse Hook — 拦截危险的 git/gh 命令，防止 Agent 擅自合并 PR
 *
 * 拦截规则：
 * - gh pr merge / glab mr merge / gitee merge_pull → stage≠prmerge 时拦截
 * - git push --force / -f / --force-with-lease → 无条件拦截
 * - git push <主分支名> → 无条件拦截
 *
 * 主线程和子 agent 均拦截（危险命令不分主子）。
 * 无条件注册（所有模型都适用）。
 */
import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk'
import { getDatabase } from '../db/database'
import { getTask } from '../db/tasks'
import { checkDangerousCommand as checkDanger } from './git-command-checker'
import { splitShellCommands } from './git-command-parser'

export type { DangerResult } from './git-command-checker'
export {
  checkDangerousCommand,
  isForceFlag,
  isMainBranchRefspec,
} from './git-command-checker'
// 重新导出纯函数，便于单测从单一入口导入
export { commandBasename, splitShellCommands, tokenizeCommand } from './git-command-parser'

// ============================================================================
// Hook 工厂
// ============================================================================

/**
 * 创建 git 命令守卫 PreToolUse Hook 回调。
 *
 * 主线程和子 agent 均拦截（危险命令不分主/子）。
 * fail-closed：DB 查询失败时按"未授权"拦截。
 *
 * @param taskId - 当前任务 ID，用于查询 stage 判断是否已授权合并
 */
export function createGitCommandGuardHook(taskId: string): HookCallback {
  return async (input, _toolUseID, _options): Promise<HookJSONOutput> => {
    const hookInput = input as PreToolUseHookInput

    // 仅拦截 Bash 工具
    if (hookInput.tool_name !== 'Bash') return {}

    const toolInput = hookInput.tool_input as Record<string, unknown> | undefined
    const command = typeof toolInput?.command === 'string' ? toolInput.command : ''
    if (!command) return {}

    // 拆分子命令，逐一检查
    const subCommands = splitShellCommands(command)
    for (const cmd of subCommands) {
      const result = checkDanger(cmd)
      if (!result.danger) continue

      // merge 类命令需确认 stage 已授权
      if (result.needsStageAuth) {
        try {
          const task = getTask(getDatabase(), taskId)
          if (task?.stage === 'prmerge') continue // 已授权，放行
        } catch {
          // DB 查询失败 → fail-closed，继续拦截
        }
      }

      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: result.reason,
        },
      }
    }

    return {}
  }
}

/**
 * 构造 Bash 工具的 PreToolUse HookCallbackMatcher 列表。
 *
 * 无条件注册（所有模型适用）。
 * 调用方需与 image-read-guard 等其他 hook 合并注入。
 */
export function buildGitCommandGuardHooks(taskId: string): HookCallbackMatcher[] {
  return [
    {
      matcher: 'Bash',
      hooks: [createGitCommandGuardHook(taskId)],
    },
  ]
}

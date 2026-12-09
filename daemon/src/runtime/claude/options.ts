/**
 * Agent SDK Options 构造
 *
 * 提供 buildAgentSdkOptions 和 DEFAULT_DISABLED_TOOLS，
 * 供 session-lifecycle 使用。
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import type { HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk'
import { mergeEnv } from '../../env-utils'
import { claudeSkillBridgeDir } from '../../services/agent-skill-dirs'
import { type AgentContext, buildSystemPrompt } from '../../services/system-prompt'
import { resolveClaudeAutoCompactWindow } from '../compaction-capability'
import { buildExternalProductInvocation } from '../external-product'
import { findClaudeCodePath } from './path'
import { resolveClaudeEngineModel } from './shared'

/**
 * 默认禁用的工具列表 — Plan / Worktree / AskUserQuestion 等交互式工具。
 *
 * daemon 启动的 Agent 是无人值守的，无法处理 Plan 审批、Worktree 隔离、
 * 用户问询这类需要人介入的交互，所以统一禁用。
 */
export const DEFAULT_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'AskUserQuestion',
] as const

/**
 * 读取 settings.json 中的 env，找出 provider 未定义的
 * ANTHROPIC_* / CLAUDE_* key，将其设为空字符串，
 * 防止 settings.json 中上一个 provider 的旧值泄漏到当前 session。
 *
 * 类似 claude-code-config-switcher PR #86 的 buildProviderSettingsJSON 逻辑：
 * - provider 定义了的 key → 保留 provider 值
 * - provider 未定义的 ANTHROPIC_* / CLAUDE_* key → 设为 ""，让 Claude Code 回退默认值
 * - 非 ANTHROPIC_ / CLAUDE_ 前缀的 key → 不处理（由 settings.json 层保留）
 *
 * @param userEnv - provider 定义的 env 变量
 * @param settingsPath - settings.json 路径（测试注入用，默认 ~/.claude/settings.json）
 * @returns 合并了空白覆盖后的 env 对象
 */
export function resolveStaleEnvOverrides(
  userEnv: Record<string, string>,
  settingsPath?: string,
): Record<string, string> {
  const path = settingsPath ?? join(homedir(), '.claude', 'settings.json')

  let settingsJson: unknown
  try {
    const raw = readFileSync(path, 'utf-8')
    settingsJson = JSON.parse(raw)
  } catch {
    // settings.json 不存在或无法解析 → 无需覆盖，直接返回原值
    return userEnv
  }

  const settingsEnv = (settingsJson as Record<string, unknown>)?.env as
    | Record<string, string>
    | undefined
  if (!settingsEnv || typeof settingsEnv !== 'object') {
    return userEnv
  }

  const result = { ...userEnv }
  for (const key of Object.keys(settingsEnv)) {
    if ((key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_')) && !(key in userEnv)) {
      result[key] = ''
    }
  }

  return result
}

/** Worker 注入的上下文压缩参数；缺省表示不应用产品阈值。 */
export interface ClaudeCompactionConfig {
  /** daemon 解析后的上下文压缩阈值（百分比）。 */
  contextCompactionPercent?: number | null
  /** 本会话模型声明的上下文窗口（tokens）。 */
  contextWindow?: number
}

/**
 * 构造 Agent SDK Options — 强制 bypassPermissions + 默认禁用交互式工具。
 *
 * 安全约束（不可被 overrides 覆盖）：
 *  - permissionMode 始终为 'bypassPermissions'
 *  - allowDangerouslySkipPermissions 始终为 true（SDK 使用 bypassPermissions 时必须）
 *
 * SDK sessionId/resume 选择（由 isResume 参数决策）：
 *  - `options.sessionId` ⟺ "创建新 session"（Claude Code CLI `--session-id`）
 *  - `options.resume`   ⟺ "恢复现有 session"（Claude Code CLI `--resume`）
 *  - 两者**互斥**（Claude Code CLI 强制：同时设置会报 "can only be used with ... if --fork-session is also specified"）
 *  - isResume 由上层按是否已有持久化的 runtime 会话计算后传入，必填
 *
 *  - resume/sessionId 不允许出现在 overrides 里（daemon-internal 字段）
 *  - wire 边界也通过 SessionOpenParamsSchema 拦截，此处为防御性深度
 *
 * 合并语义：
 *  - overrides.disallowedTools 与 DEFAULT_DISABLED_TOOLS 合并去重
 *  - overrides.env（provider 的 ANTHROPIC_*）通过 settings.env 传递（flag settings 层，
 *    优先级最高，避免被 ~/.claude/settings.json 覆盖；见 commit 982a57b）
 *  - overrides 中其他字段（model/maxTurns/...）原样保留
 *  - 当提供 context 时，追加静态 systemPrompt（BeeCodeAI 系统规则）
 *  - 设置 env 为 Worker 已完成 finalization 的 session 环境
 *  - 设置 stderr 回调把 SDK 子进程 stderr 流到 daemon 日志
 *  - hooks 参数用于注入 daemon 级别的 PreToolUse/PostToolUse hook
 *  - isResume（必填）由上层按是否已有持久化的 runtime 会话计算后传入，直接决策 resume/sessionId
 *  - baseEnv（Worker 注入）作为 CLI 环境基底，保证 session PATH/工具环境隔离
 *  - compaction（Worker 注入）按窗口百分比换算 Claude Code 的 autoCompactWindow
 */
export async function buildAgentSdkOptions(
  workdir: string,
  isResume: boolean,
  context?: AgentContext,
  overrides?: Record<string, unknown>,
  sessionId?: string,
  _agentId?: number,
  _taskId?: number,
  hooks?: Partial<Record<string, HookCallbackMatcher[]>>,
  baseEnv?: Record<string, string>,
  systemPromptText?: string,
  compaction?: ClaudeCompactionConfig,
): Promise<Options> {
  const user = overrides ?? {}
  const userDisabled = Array.isArray(user.disallowedTools) ? user.disallowedTools : []
  const disallowedTools = Array.from(
    new Set<string>([...DEFAULT_DISABLED_TOOLS, ...(userDisabled as string[])]),
  )

  // 构建 systemPrompt：使用 SDK 的 preset.append 选项
  const systemPrompt = context
    ? {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append: buildSystemPrompt(),
      }
    : systemPromptText
      ? {
          type: 'preset' as const,
          preset: 'claude_code' as const,
          append: systemPromptText,
        }
      : undefined

  // Provider env 通过最高优先级 flag settings 传递，覆盖用户 settings.json。
  // Provider 未定义的旧 ANTHROPIC_*/CLAUDE_* 值显式清空，避免切换 Provider 后泄漏。
  const rawUserEnv = (user.env as Record<string, string> | undefined) ?? {}
  const providerValues = [...new Set(Object.values(rawUserEnv).filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  )
  const hasProviderEnv = Object.keys(rawUserEnv).length > 0
  const sessionHome = baseEnv?.HOME ?? baseEnv?.USERPROFILE
  const settingsPath = sessionHome ? join(sessionHome, '.claude', 'settings.json') : undefined
  const resolvedUserEnv = hasProviderEnv
    ? resolveStaleEnvOverrides(rawUserEnv, settingsPath)
    : rawUserEnv
  // Claude Code CLI receives provider variables through settings.env.  It only
  // understands the literal `[1m]` suffix: the suffix enables the model's 1M
  // context window, and the canonical model id (without the suffix) is what
  // reaches the provider.  A 1M declaration is normalized to that spelling
  // (e.g. `[1.0m]` / `[1000k]`) so the engine does not fall back to its 200K
  // unknown-model default.  Other product suffixes (`[128k]`, `[2m]`, ...) are
  // not understood by Claude Code and would be sent to the provider as part of
  // the model id, so only those are stripped.
  const userEnv = { ...resolvedUserEnv }
  if (Object.hasOwn(userEnv, 'ANTHROPIC_MODEL') && userEnv.ANTHROPIC_MODEL) {
    const engineModel = resolveClaudeEngineModel(userEnv.ANTHROPIC_MODEL).model
    if (engineModel) userEnv.ANTHROPIC_MODEL = engineModel
  }
  let settings = user.settings as Record<string, unknown> | undefined
  if (settings?.apiKeyHelper !== undefined) {
    throw new Error('Claude Runtime does not support apiKeyHelper overrides')
  }
  if (Object.keys(rawUserEnv).some((name) => name.startsWith('OPENAI_'))) {
    throw new Error('Claude Runtime does not support OpenAI-compatible provider config')
  }
  const secrets = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']
    .map((name) => rawUserEnv[name]?.trim())
    .filter((value): value is string => Boolean(value))
  if (new Set(secrets).size > 1) {
    throw new Error('Claude provider config contains multiple authentication secrets')
  }
  if (Object.keys(userEnv).length > 0) {
    settings = { ...(settings ?? {}), env: userEnv }
  }

  // BeeCodeAI 任务提交只使用任务已有的 git 身份（user.name/user.email）。
  // Claude Code 默认会在模型提示词里要求追加 Co-Authored-By / Generated with
  // Claude Code；这里在 flag settings 层显式置空，覆盖用户 ~/.claude/settings.json
  // 的 attribution。includeGitInstructions 保持默认，内置提交工作流说明不受影响。
  settings = {
    ...(settings ?? {}),
    attribution: { commit: '', pr: '' },
  }

  // 上下文压缩：Claude Code 的 autoCompactWindow 是"触发压缩时的有效窗口"，
  // 它等于实际触发点 + 33K 压缩 buffer。产品按模型窗口的百分比配置触发点，
  // 这里换算成 autoCompactWindow 交给引擎，由引擎自己执行压缩。
  // 不使用 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE：它按引擎自身窗口取百分比，
  // 无法表达产品配置的窗口与 buffer，且跨 CLI 版本行为不稳定。
  const compactionPercent = compaction?.contextCompactionPercent
  const compactionWindow = compaction?.contextWindow
  if (compactionPercent != null && compactionWindow !== undefined && compactionWindow > 0) {
    settings = {
      ...(settings ?? {}),
      autoCompactWindow: resolveClaudeAutoCompactWindow(compactionWindow, compactionPercent),
    }
  }

  // Worker 路径直接使用已经 finalization 的 sessionEnv；非 Worker 调用保持 process.env。
  const env = baseEnv ? { ...baseEnv } : mergeEnv()

  // 技能主目录以 ~/.agents/skills 为唯一来源；Claude 通过我们自己的桥接目录 + --add-dir 读取，
  // 不改 ~/.claude。桥接目录准备失败只记日志（技能是辅助资产）。
  const skillBridgeDir = claudeSkillBridgeDir(baseEnv ?? (process.env as Record<string, string>))
  const existingAdditionalDirs = Array.isArray(user.additionalDirectories)
    ? (user.additionalDirectories as string[])
    : []

  // stderr hook：把 Claude Code 子进程 stderr 流到 daemon 日志
  // 没有这个 hook，SDK 默认 stdio[2]="ignore"，子进程 stderr 在内核就被丢弃，
  // daemon 只能看到通用的 "Claude Code process exited with code N"
  // 而看不到 Claude Code 输出的真实错误（例如 "Session ID X is already in use"）
  const sessionLabel = sessionId ?? 'unknown'
  const stderr = (data: string): void => {
    const text = data.endsWith('\n') ? data.slice(0, -1) : data
    for (const line of text.split('\n')) {
      if (!line) continue
      const redacted = providerValues.reduce(
        (current, value) => current.replaceAll(value, '[REDACTED]'),
        line,
      )
      console.error(`[sdk:stderr session=${sessionLabel}] ${redacted}`)
    }
  }

  // sessionId/resume 决策：isResume 由上层按是否已有持久化的 runtime 会话计算后传入，必填
  const useResume: boolean = isResume

  const claudePath = await findClaudeCodePath()
  if (!claudePath) throw new Error('Claude Code executable is unavailable in the Worker PATH')
  console.log(`[agent-options] Using system Claude Code: ${claudePath}`)

  const result: Record<string, unknown> = {
    ...user,
    cwd: workdir,
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    disallowedTools,
    systemPrompt,
    settings,
    env,
    stderr,
    pathToClaudeCodeExecutable: claudePath,

    // 加载登录用户与仓库项目配置；其余 Worker 约束仍由 BeeCodeAI 显式选项管理。
    settingSources: ['user', 'project'],

    // 技能桥接目录：~/.agents/skills 通过 <bridge>/.claude/skills 软链暴露给 Claude。
    ...(skillBridgeDir
      ? { additionalDirectories: [...new Set([...existingAdditionalDirs, skillBridgeDir])] }
      : {}),

    // 额外 CLI 参数：启用消息回放确认机制
    // 让 SDK 在启动时回放用户消息，前端可以确认消息已被接收
    extraArgs: {
      'replay-user-messages': null,
    },

    // 子 agent 文本转发：让前端能看到子 agent 的完整对话
    forwardSubagentText: true,

    // 关闭流式增量消息，减少 websocket 数据传输量
    // 最终完整消息（assistant/result/system 等）仍然正常推送
    includePartialMessages: false,

    // 包含 hook 事件：让前端能看到 hook 生命周期事件
    includeHookEvents: true,
  }

  if (['.bat', '.cmd'].includes(win32.extname(claudePath).toLowerCase())) {
    result.spawnClaudeCodeProcess = (spawnOptions: {
      command: string
      args: string[]
      cwd: string
      env: Record<string, string>
      signal: AbortSignal
    }) => {
      const invocation = buildExternalProductInvocation(
        spawnOptions.command,
        spawnOptions.args,
        spawnOptions.env,
      )
      const child = spawn(invocation.executable, invocation.args, {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        signal: spawnOptions.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child.stderr?.on('data', (data) => stderr(String(data)))
      return child
    }
  }

  // daemon 注入的 hooks
  // TODO: 当前是覆盖而非合并。如果未来 wire 协议支持用户自定义 hooks，
  // 需要改为 merge 逻辑（daemon hooks 优先级更高），避免覆盖用户 hooks。
  if (hooks && Object.keys(hooks).length > 0) {
    ;(result as Record<string, unknown>).hooks = hooks
  }

  // 防御性深度校验：resume/sessionId 是 daemon-internal 字段，不允许出现在 overrides 里。
  // wire 边界（SessionOpenParamsSchema）已经拦截，但 buildAgentSdkOptions 也保护：
  // 防止 daemon 内部调用方误用导致静默错误（曾经是 delete，违背调用方意图）。
  if (user.resume !== undefined || user.sessionId !== undefined) {
    throw new Error(
      `buildAgentSdkOptions: overrides.resume/sessionId 不允许传入，` +
        `由接入器基于 transcript 状态决策（收到 resume=${JSON.stringify(user.resume)}, sessionId=${JSON.stringify(user.sessionId)}）`,
    )
  }

  if (sessionId) {
    if (useResume) {
      result.resume = sessionId
    } else {
      result.sessionId = sessionId
    }
  }
  return result as Options
}

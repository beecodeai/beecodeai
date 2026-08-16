/**
 * Agent SDK Options 构造
 *
 * 提供 buildAgentSdkOptions 和 DEFAULT_DISABLED_TOOLS，
 * 供 session-lifecycle 使用。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk'
import { mergeEnv } from '../../env-utils'
import { type AgentContext, buildSystemPrompt } from '../../services/system-prompt'
import { createClaudeCodeSpawner } from './claude-spawn'
import { CLAUDE_API_KEY_HELPER_ENV } from './options-constants'
import { findClaudeCodePath } from './path'

export { CLAUDE_API_KEY_HELPER_ENV } from './options-constants'

const claudeApiKeyHelperPath = fileURLToPath(
  new URL('../../../bin/claude-api-key-helper.mjs', import.meta.url),
)

function shellWord(value: string): string {
  if (value.includes('\0') || value.includes('\n') || value.includes('\r'))
    throw new Error('Claude API key helper path is invalid')
  return `'${value.replaceAll("'", "'\\''")}'`
}

const claudeApiKeyHelperCommand = `${shellWord(process.execPath)} ${shellWord(claudeApiKeyHelperPath)}`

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
 *  - isResume 由上层 computeSdkResume() 计算后传入，必填
 *
 *  - resume/sessionId 不允许出现在 overrides 里（daemon-internal 字段）
 *  - wire 边界也通过 SessionOpenParamsSchema 拦截，此处为防御性深度
 *
 * 合并语义：
 *  - overrides.disallowedTools 与 DEFAULT_DISABLED_TOOLS 合并去重
 *  - overrides.env（provider 的 ANTHROPIC_*）通过 settings.env 传递（flag settings 层，
 *    优先级最高，避免被 ~/.claude/settings.json 覆盖；见 commit 982a57b）
 *  - overrides 中其他字段（model/maxTurns/...）原样保留
 *  - 当提供 context 时，构建 systemPrompt 注入 Agent 身份和 CLI 参考
 *  - 设置 env 为 Worker 已完成 finalization 的 session 环境
 *  - 设置 stderr 回调把 SDK 子进程 stderr 流到 daemon 日志
 *  - hooks 参数用于注入 daemon 级别的 PreToolUse/PostToolUse hook（如 image-read-guard）
 *  - isResume（必填）由上层 computeSdkResume() 计算后传入，直接决策 resume/sessionId
 *  - baseEnv（Worker 注入）作为 CLI 环境基底，保证 session PATH/工具环境隔离
 */
export async function buildAgentSdkOptions(
  workdir: string,
  isResume: boolean,
  context?: AgentContext,
  overrides?: Record<string, unknown>,
  sessionId?: string,
  _agentId?: string,
  _taskId?: number,
  hooks?: Partial<Record<string, HookCallbackMatcher[]>>,
  baseEnv?: Record<string, string>,
  systemPromptText?: string,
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
        append: buildSystemPrompt(context),
      }
    : systemPromptText
      ? {
          type: 'preset' as const,
          preset: 'claude_code' as const,
          append: systemPromptText,
        }
      : undefined

  // provider 的非 secret env 通过最高优先级 settings.env 传递；认证值仅由受控 helper 从子进程 env 读取。
  // 原因：~/.claude/settings.json 的 env 优先级高于命令行环境变量（options.env），
  // 如果直接放 options.env 会被 settings.json 覆盖，导致切换 provider 时第三方 API 返回 400。
  // settings.env 属于 "flag settings" 层，优先级最高（见 SDK sdk.d.ts:1618-1634）。
  //
  // resolveStaleEnvOverrides 确保 provider 未定义的 ANTHROPIC_*/CLAUDE_* key 被设为空字符串，
  // 防止 settings.json 中上一个 provider 的旧值（如 ANTHROPIC_MODEL）泄漏到当前 session。
  // 仅在有 provider env 时才调用（无 provider env 时不需处理 stale key）。
  const rawUserEnv = (user.env as Record<string, string> | undefined) ?? {}
  const hasProviderEnv = Object.keys(rawUserEnv).length > 0
  const userEnv = hasProviderEnv ? resolveStaleEnvOverrides(rawUserEnv) : rawUserEnv
  let settings = user.settings as Record<string, unknown> | undefined
  if (Object.keys(rawUserEnv).some((name) => name.startsWith('OPENAI_'))) {
    throw new Error('Claude Runtime does not support OpenAI-compatible provider config')
  }
  const secretEntries = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']
    .map((name) => [name, rawUserEnv[name]?.trim()] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
  const distinctSecrets = new Set(secretEntries.map(([, value]) => value))
  if (distinctSecrets.size > 1) {
    throw new Error('Claude provider config contains multiple authentication secrets')
  }
  const providerSecret = secretEntries[0]?.[1]
  if (providerSecret && settings?.apiKeyHelper !== undefined) {
    throw new Error('Claude provider apiKeyHelper is daemon-owned')
  }
  if (providerSecret) {
    userEnv.ANTHROPIC_AUTH_TOKEN = ''
    userEnv.ANTHROPIC_API_KEY = ''
    userEnv.OPENAI_API_KEY = ''
    settings = { ...(settings ?? {}), apiKeyHelper: claudeApiKeyHelperCommand }
  }
  if (Object.keys(userEnv).length > 0) {
    settings = { ...(settings ?? {}), env: userEnv }
  }

  // Worker 路径直接使用已经 finalization 的 sessionEnv；非 Worker 调用保持 process.env。
  // 这里不再拼 PATH 或身份，避免 adapter 成为第二个环境真源。
  const env = baseEnv ? { ...baseEnv } : mergeEnv()
  if (providerSecret) env[CLAUDE_API_KEY_HELPER_ENV] = providerSecret

  // stderr hook：把 Claude Code 子进程 stderr 流到 daemon 日志
  // 没有这个 hook，SDK 默认 stdio[2]="ignore"，子进程 stderr 在内核就被丢弃，
  // daemon 只能看到通用的 "Claude Code process exited with code N"
  // 而看不到 Claude Code 输出的真实错误（例如 "Session ID X is already in use"）
  const sessionLabel = sessionId ?? 'unknown'
  const stderr = (data: string): void => {
    const text = data.endsWith('\n') ? data.slice(0, -1) : data
    for (const line of text.split('\n')) {
      if (line) console.error(`[sdk:stderr session=${sessionLabel}] ${line}`)
    }
  }

  // sessionId/resume 决策：isResume 由上层 computeSdkResume() 计算后传入，必填
  const useResume: boolean = isResume

  // 查找系统安装的 Claude Code，优先使用系统版本
  const claudePath = await findClaudeCodePath()
  if (claudePath) {
    console.log(`[agent-options] Using system Claude Code: ${claudePath}`)
  }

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
    spawnClaudeCodeProcess: createClaudeCodeSpawner(stderr, claudeApiKeyHelperCommand),
    ...(claudePath ? { pathToClaudeCodeExecutable: claudePath } : {}),

    // 显式设置配置源：加载所有三级配置（user/project/local）
    // 必须包含 'project' 才能加载 CLAUDE.md 文件
    settingSources: ['user', 'project', 'local'],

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

  // daemon 注入的 hooks（如 image-read-guard PreToolUse hook）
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
        `由 daemon 基于 transcript 状态决策（收到 resume=${JSON.stringify(user.resume)}, sessionId=${JSON.stringify(user.sessionId)}）`,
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

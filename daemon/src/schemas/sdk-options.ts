/**
 * Options 类型 zod schema
 *
 * SdkOptionsSchema = 远程场景可序列化的 Options 字段。
 * 函数/回调字段由 sdk/callbacks.ts 的 SdkCallbackOptions interface 负责。
 * 完整 Options = z.infer<typeof SdkOptionsSchema> & SdkCallbackOptions。
 *
 * 子类型：ThinkingConfig, EffortLevel, OutputFormat, SystemPromptPreset。
 */

import { z } from 'zod'
import { SdkBetaSchema } from './beta'
import { PermissionModeSchema } from './permissions'
import { TaskBudgetSchema, ToolConfigSchema } from './tools'

// ─── SettingSource ────────────────────────────────────────────────────

export const SettingSourceSchema = z.enum(['user', 'project', 'local'])

export type SettingSource = z.infer<typeof SettingSourceSchema>

// ─── EffortLevel ──────────────────────────────────────────────────────

export const EffortLevelSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])

// EffortLevel 类型 re-export 自 SDK（B 类：shape 与 SDK 等价）
export type { EffortLevel } from '@anthropic-ai/claude-agent-sdk'

// ─── ThinkingConfig ───────────────────────────────────────────────────

export const ThinkingDisabledSchema = z.object({
  type: z.literal('disabled'),
})

export const ThinkingEnabledSchema = z.object({
  type: z.literal('enabled'),
  budgetTokens: z.number().optional(),
  display: z.enum(['summarized', 'omitted']).optional(),
})

export const ThinkingAdaptiveSchema = z.object({
  type: z.literal('adaptive'),
  budgetTokens: z.number().optional(),
  display: z.enum(['summarized', 'omitted']).optional(),
})

export const ThinkingConfigSchema = z.union([
  ThinkingAdaptiveSchema,
  ThinkingEnabledSchema,
  ThinkingDisabledSchema,
])

export type ThinkingConfig = z.infer<typeof ThinkingConfigSchema>

// ─── OutputFormat ─────────────────────────────────────────────────────

export const OutputFormatSchema = z.object({
  type: z.literal('json_schema'),
  schema: z.record(z.string(), z.unknown()),
})

export type OutputFormat = z.infer<typeof OutputFormatSchema>

// ─── SystemPromptPreset ───────────────────────────────────────────────

export const SystemPromptPresetSchema = z.object({
  type: z.literal('preset'),
  preset: z.literal('claude_code'),
  append: z.string().optional(),
  excludeDynamicSections: z.boolean().optional(),
})

export type SystemPromptPreset = z.infer<typeof SystemPromptPresetSchema>

// ─── SdkOptionsSchema — 完整可序列化字段 ───────────────────────────────
// 对齐 SDK Options 类型，排除函数/回调字段（canUseTool, onElicitation,
// stderr, spawnClaudeCodeProcess, hooks, sessionStore, abortController）

export const SdkOptionsSchema = z
  .object({
    // 控制
    additionalDirectories: z.array(z.string()).optional(),
    agent: z.string().optional(),

    // 会话
    continue: z.boolean().optional(),
    cwd: z.string().optional(),
    tools: z
      .union([
        z.array(z.string()),
        z.object({
          type: z.literal('preset'),
          preset: z.literal('claude_code'),
        }),
      ])
      .optional(),
    env: z.record(z.string(), z.string().optional()).optional(),
    fallbackModel: z.string().optional(),

    // 文件
    enableFileCheckpointing: z.boolean().optional(),
    toolConfig: ToolConfigSchema.optional(),
    forkSession: z.boolean().optional(),

    // 功能
    betas: z.array(SdkBetaSchema).optional(),
    includeHookEvents: z.boolean().optional(),
    includePartialMessages: z.boolean().optional(),
    forwardSubagentText: z.boolean().optional(),

    // 会话恢复
    resume: z.string().optional(),
    sessionId: z.string().optional(),
    resumeSessionAt: z.string().optional(),

    // 模型
    thinking: ThinkingConfigSchema.optional(),
    effort: EffortLevelSchema.optional(),
    maxThinkingTokens: z.number().optional(),
    maxTurns: z.number().optional(),
    maxBudgetUsd: z.number().optional(),
    taskBudget: TaskBudgetSchema.optional(),
    model: z.string().optional(),
    outputFormat: OutputFormatSchema.optional(),

    // 权限
    permissionMode: PermissionModeSchema.optional(),
    planModeInstructions: z.string().optional(),
    allowDangerouslySkipPermissions: z.boolean().optional(),

    // 插件
    promptSuggestions: z.boolean().optional(),
    agentProgressSummaries: z.boolean().optional(),

    settingSources: z.array(SettingSourceSchema).optional(),
    skills: z.union([z.array(z.string()), z.literal('all')]).optional(),

    // 系统
    systemPrompt: z.union([z.string(), z.array(z.string()), SystemPromptPresetSchema]).optional(),
    title: z.string().optional(),
  })
  .loose()

export type Options = z.infer<typeof SdkOptionsSchema>

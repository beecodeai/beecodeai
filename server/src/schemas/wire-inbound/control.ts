/**
 * Wire inbound params schemas — control handlers (Phase 2 segment 1)
 *
 * 每个 control method 一个整 params schema，handler 内直接 parseInbound() 校验。
 * 命名约定：{MethodName}ParamsSchema，类型为 {MethodName}Params。
 */

import { z } from 'zod'
import { PermissionModeSchema } from '../permissions'

// ─── 共用基础 ──────────────────────────────────────────────────────

const WithSessionIdSchema = z.object({ sessionId: z.string().min(1) })

// ─── 仅需 sessionId 的方法 ────────────────────────────────────────

export const InterruptParamsSchema = WithSessionIdSchema
export type InterruptParams = z.infer<typeof InterruptParamsSchema>

export const CloseParamsSchema = WithSessionIdSchema
export type CloseParams = z.infer<typeof CloseParamsSchema>

export const InitializationResultParamsSchema = WithSessionIdSchema
export type InitializationResultParams = z.infer<typeof InitializationResultParamsSchema>

export const SupportedModelsParamsSchema = WithSessionIdSchema
export type SupportedModelsParams = z.infer<typeof SupportedModelsParamsSchema>

export const SupportedAgentsParamsSchema = WithSessionIdSchema
export type SupportedAgentsParams = z.infer<typeof SupportedAgentsParamsSchema>

export const SupportedCommandsParamsSchema = WithSessionIdSchema
export type SupportedCommandsParams = z.infer<typeof SupportedCommandsParamsSchema>

export const McpServerStatusParamsSchema = WithSessionIdSchema
export type McpServerStatusParams = z.infer<typeof McpServerStatusParamsSchema>

export const GetContextUsageParamsSchema = WithSessionIdSchema
export type GetContextUsageParams = z.infer<typeof GetContextUsageParamsSchema>

export const AccountInfoParamsSchema = WithSessionIdSchema
export type AccountInfoParams = z.infer<typeof AccountInfoParamsSchema>

export const ReloadPluginsParamsSchema = WithSessionIdSchema
export type ReloadPluginsParams = z.infer<typeof ReloadPluginsParamsSchema>

// ─── 带额外参数的方法 ─────────────────────────────────────────────

export const SetPermissionModeParamsSchema = WithSessionIdSchema.extend({
  mode: PermissionModeSchema,
})
export type SetPermissionModeParams = z.infer<typeof SetPermissionModeParamsSchema>

// setModel：model 可选；缺省/显式 null/字符串 都允许（旧行为：缺省传 null = reset）
export const SetModelParamsSchema = WithSessionIdSchema.extend({
  model: z.string().nullish(),
})
export type SetModelParams = z.infer<typeof SetModelParamsSchema>

// setMcpServers：servers 是任意结构（SDK 端校验）
export const SetMcpServersParamsSchema = WithSessionIdSchema.extend({
  servers: z.unknown().refine((v) => v !== undefined && v !== null, {
    message: 'Required',
  }),
})
export type SetMcpServersParams = z.infer<typeof SetMcpServersParamsSchema>

export const ReconnectMcpServerParamsSchema = WithSessionIdSchema.extend({
  serverName: z.string().min(1),
})
export type ReconnectMcpServerParams = z.infer<typeof ReconnectMcpServerParamsSchema>

export const ToggleMcpServerParamsSchema = WithSessionIdSchema.extend({
  serverName: z.string().min(1),
  enabled: z.boolean(),
})
export type ToggleMcpServerParams = z.infer<typeof ToggleMcpServerParamsSchema>

export const ReadFileParamsSchema = WithSessionIdSchema.extend({
  path: z.string().min(1),
  maxBytes: z.number().int().positive().optional(),
  encoding: z.string().optional(),
})
export type ReadFileParams = z.infer<typeof ReadFileParamsSchema>

export const RewindFilesParamsSchema = WithSessionIdSchema.extend({
  userMessageId: z.string().min(1),
  dryRun: z.boolean().optional(),
})
export type RewindFilesParams = z.infer<typeof RewindFilesParamsSchema>

export const StopTaskParamsSchema = WithSessionIdSchema.extend({
  taskId: z.string().min(1),
})
export type StopTaskParams = z.infer<typeof StopTaskParamsSchema>

export const ApplyFlagSettingsParamsSchema = WithSessionIdSchema.extend({
  settings: z.unknown().refine((v) => v !== undefined && v !== null, {
    message: 'Required',
  }),
})
export type ApplyFlagSettingsParams = z.infer<typeof ApplyFlagSettingsParamsSchema>

export const SeedReadStateParamsSchema = WithSessionIdSchema.extend({
  path: z.string().min(1),
  mtime: z.number(),
})
export type SeedReadStateParams = z.infer<typeof SeedReadStateParamsSchema>

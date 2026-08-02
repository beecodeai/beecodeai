/**
 * Agent 相关类型 — SDK AgentDefinition/Info/Model zod schema + daemon 实体 CRUD wire 类型
 *
 * 类型分类：
 * - AgentInfo / ModelInfo: B 类，shape 与 SDK 等价，type 从 SDK re-export，
 *   zod schema 保留作为 control.ts 复合 schema 的 building block。
 * - AgentDefinition: C 类 wire 投影 — local 接受更宽松的 mcpServers（兼容字符串/对象），
 *   不接受 SDK 的 criticalSystemReminder_EXPERIMENTAL 实验字段。type/schema 全保留。
 * - AgentResponse / CreateAgentParams / 等: daemon 实体 CRUD wire 类型，非 SDK 概念。
 */

import { z } from 'zod'
import { PermissionModeSchema } from './permissions'

// AgentDefinition (C 类 wire 投影，type 和 schema 都保留)
export const AgentDefinitionSchema = z.object({
  description: z.string(),
  tools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  prompt: z.string(),
  model: z.string().optional(),
  mcpServers: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).optional(),
  skills: z.array(z.string()).optional(),
  initialPrompt: z.string().optional(),
  maxTurns: z.number().optional(),
  background: z.boolean().optional(),
  memory: z.enum(['user', 'project', 'local']).optional(),
  effort: z.union([z.enum(['low', 'medium', 'high', 'xhigh', 'max']), z.number()]).optional(),
  permissionMode: PermissionModeSchema.optional(),
})

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>

// AgentInfo (B 类，type 从 SDK re-export)
export const AgentInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  model: z.string().optional(),
})

// ModelInfo (B 类，type 从 SDK re-export)
export const ModelInfoSchema = z.object({
  value: z.string(),
  displayName: z.string(),
  description: z.string(),
  supportsEffort: z.boolean().optional(),
  supportedEffortLevels: z.array(z.enum(['low', 'medium', 'high', 'xhigh', 'max'])).optional(),
  supportsAdaptiveThinking: z.boolean().optional(),
  supportsFastMode: z.boolean().optional(),
  supportsAutoMode: z.boolean().optional(),
})

export type { AgentInfo, ModelInfo } from '@anthropic-ai/claude-agent-sdk'

// ─── daemon 实体 CRUD wire 类型（agent module/{list,get,create,update}） ─

export interface AgentResponse {
  id: string
  display_name: string
  provider_id: string
  builtin_model: string
  description: string
  runtime_type: string
  message_delivery_mode: 'external' | null
  message_delivery_script: string | null
  order: number | null
  deleted_at: number | null
  created_at: number
  updated_at: number
}

export interface CreateAgentParams {
  id: string
  display_name?: string
  provider_id?: string
  builtin_model?: string
  /** Runtime 类型，默认 'claude'。创建后不可修改 */
  runtime_type?: string
  message_delivery_mode?: 'external' | null
  message_delivery_script?: string | null
  order?: number | null
}

export interface UpdateAgentParams {
  display_name?: string
  provider_id?: string
  builtin_model?: string
  message_delivery_script?: string
  order?: number | null
}

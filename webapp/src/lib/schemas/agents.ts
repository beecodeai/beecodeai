/**
 * Agent 相关类型 zod schema — AgentDefinition, AgentInfo, ModelInfo
 */

import { z } from 'zod'

// AgentDefinition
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
})

export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>

// AgentInfo
export const AgentInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  model: z.string().optional(),
})

export type AgentInfo = z.infer<typeof AgentInfoSchema>

// ModelInfo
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

export type ModelInfo = z.infer<typeof ModelInfoSchema>

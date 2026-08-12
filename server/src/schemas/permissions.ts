/**
 * 权限相关类型 zod schema
 *
 * Types — 全部 re-export SDK，shape 与 SDK 0.2.138 等价。
 * Schemas — 保留为「wire 接受合约」，作 OptionsSchema / AgentDefinitionSchema 等
 *           复合 schema 的 building block；如果未来 SDK 加值而此 schema 不加，
 *           即表示「daemon wire 层暂不接受新值」（精确收紧 vs 隐式漂移）。
 */

import { z } from 'zod'

// ─── Types (B 类：与 SDK 同形，从 SDK re-export) ────────────────────────

export type {
  PermissionBehavior,
  PermissionDecisionClassification,
  PermissionMode,
  PermissionResult,
  PermissionRuleValue,
  PermissionUpdate,
  PermissionUpdateDestination,
} from '@anthropic-ai/claude-agent-sdk'

// ─── Schemas (作为复合 schema 的 building block 保留) ─────────────────

// PermissionMode
export const PermissionModeSchema = z.enum([
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
  'auto',
])

// PermissionBehavior
export const PermissionBehaviorSchema = z.enum(['allow', 'deny', 'ask'])

// PermissionDecisionClassification
export const PermissionDecisionClassificationSchema = z.enum([
  'user_temporary',
  'user_permanent',
  'user_reject',
])

// PermissionUpdateDestination
export const PermissionUpdateDestinationSchema = z.enum([
  'userSettings',
  'projectSettings',
  'localSettings',
  'session',
  'cliArg',
])

// PermissionRuleValue
export const PermissionRuleValueSchema = z.object({
  toolName: z.string(),
  ruleContent: z.string().optional(),
})

// PermissionUpdate
export const PermissionUpdateSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('addRules'),
    rules: z.array(PermissionRuleValueSchema),
    behavior: PermissionBehaviorSchema,
    destination: PermissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal('replaceRules'),
    rules: z.array(PermissionRuleValueSchema),
    behavior: PermissionBehaviorSchema,
    destination: PermissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal('removeRules'),
    rules: z.array(PermissionRuleValueSchema),
    behavior: PermissionBehaviorSchema,
    destination: PermissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal('setMode'),
    mode: PermissionModeSchema,
    destination: PermissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal('addDirectories'),
    directories: z.array(z.string()),
    destination: PermissionUpdateDestinationSchema,
  }),
  z.object({
    type: z.literal('removeDirectories'),
    directories: z.array(z.string()),
    destination: PermissionUpdateDestinationSchema,
  }),
])

// PermissionResult
export const PermissionResultSchema = z.discriminatedUnion('behavior', [
  z.object({
    behavior: z.literal('allow'),
    updatedInput: z.record(z.string(), z.unknown()).optional(),
    updatedPermissions: z.array(PermissionUpdateSchema).optional(),
    toolUseID: z.string().optional(),
    decisionClassification: PermissionDecisionClassificationSchema.optional(),
  }),
  z.object({
    behavior: z.literal('deny'),
    message: z.string(),
    interrupt: z.boolean().optional(),
    toolUseID: z.string().optional(),
    decisionClassification: PermissionDecisionClassificationSchema.optional(),
  }),
])

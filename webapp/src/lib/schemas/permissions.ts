/**
 * 权限相关类型 zod schema
 */

import { z } from 'zod'

// PermissionMode
export const PermissionModeSchema = z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'auto'])

export type PermissionMode = z.infer<typeof PermissionModeSchema>

// PermissionBehavior
export const PermissionBehaviorSchema = z.enum(['allow', 'deny', 'ask'])

export type PermissionBehavior = z.infer<typeof PermissionBehaviorSchema>

// PermissionDecisionClassification
export const PermissionDecisionClassificationSchema = z.enum([
  'user_temporary',
  'user_permanent',
  'user_reject',
])

export type PermissionDecisionClassification = z.infer<
  typeof PermissionDecisionClassificationSchema
>

// PermissionUpdateDestination
export const PermissionUpdateDestinationSchema = z.enum([
  'userSettings',
  'projectSettings',
  'localSettings',
  'session',
  'cliArg',
])

export type PermissionUpdateDestination = z.infer<typeof PermissionUpdateDestinationSchema>

// PermissionRuleValue
export const PermissionRuleValueSchema = z.object({
  toolName: z.string(),
  ruleContent: z.string().optional(),
})

export type PermissionRuleValue = z.infer<typeof PermissionRuleValueSchema>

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

export type PermissionUpdate = z.infer<typeof PermissionUpdateSchema>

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

export type PermissionResult = z.infer<typeof PermissionResultSchema>

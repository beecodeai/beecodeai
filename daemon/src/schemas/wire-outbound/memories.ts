import { z } from 'zod'

const MemoryScopeSchema = z.enum(['agent', 'repo'])
const EffectiveContextSchema = z.object({
  capacityTokens: z.number().int().positive(),
  usedTokens: z.number().int().nonnegative(),
})

export const AgentMemorySchema = z.object({
  id: z.number().int().positive(),
  scope: MemoryScopeSchema,
  memoryPoolId: z.number().int().positive().safe().nullable(),
  repoId: z.number().int().positive().safe().nullable(),
  name: z.string().nullable(),
  content: z.string(),
  maintainedBy: z.enum(['human', 'agent']),
  createdTaskId: z.number().int().positive().safe().nullable(),
  createdAgentId: z.number().int().positive().safe().nullable(),
  lastUsedTaskId: z.number().int().positive().safe().nullable(),
  usedTaskCount: z.number().int().nonnegative(),
  lastActivatedAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAt: z.number().int().nullable(),
})
export const AgentMemoryViewSchema = AgentMemorySchema.extend({
  status: z.enum(['active', 'overflow', 'forgotten']),
  rank: z.number().int().positive().nullable(),
  contentTokens: z.number().int().nonnegative(),
  reinforceNotes: z.array(
    z.object({
      taskId: z.number().int().positive().safe(),
      note: z.string(),
      agentId: z.number().int().positive().safe(),
      createdAt: z.number().int(),
    }),
  ),
})
export const AgentMemoryStateSchema = z.object({
  effectiveContexts: z.object({
    agent: EffectiveContextSchema.optional(),
    repo: EffectiveContextSchema.optional(),
  }),
  items: z.array(AgentMemoryViewSchema),
})
export const AgentMemoryMutationStateSchema = z.object({
  affectedMemoryIds: z.array(z.number().int().positive()),
})
export const AgentMemoryReinforceRecordSchema = z.object({
  memoryId: z.number().int().positive(),
  taskId: z.number().int().positive(),
  agentId: z.number().int().positive(),
  note: z.string(),
  createdAt: z.number().int(),
})

export type AgentMemoryOut = z.infer<typeof AgentMemorySchema>
export type AgentMemoryViewOut = z.infer<typeof AgentMemoryViewSchema>
export type AgentMemoryStateOut = z.infer<typeof AgentMemoryStateSchema>
export type AgentMemoryMutationStateOut = z.infer<typeof AgentMemoryMutationStateSchema>
export type AgentMemoryReinforceRecordOut = z.infer<typeof AgentMemoryReinforceRecordSchema>

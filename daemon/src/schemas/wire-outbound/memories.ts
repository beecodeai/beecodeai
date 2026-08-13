import { z } from 'zod'

export const AgentMemorySchema = z.object({
  id: z.number().int().positive(),
  agentId: z.string(),
  content: z.string(),
  maintainedBy: z.enum(['human', 'agent']),
  createdTaskId: z.string().nullable(),
  lastUsedTaskId: z.string().nullable(),
  lastActivatedAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAt: z.number().int().nullable(),
})

export const AgentMemoryViewSchema = AgentMemorySchema.extend({
  status: z.enum(['active', 'overflow', 'forgotten']),
  rank: z.number().int().positive().nullable(),
  contentChars: z.number().int().nonnegative(),
})

export const AgentMemoryStateSchema = z.object({
  effectiveContext: z.object({
    capacityChars: z.number().int().positive(),
    usedChars: z.number().int().nonnegative(),
  }),
  memories: z.array(AgentMemoryViewSchema),
})

export const AgentMemoryMutationStateSchema = AgentMemoryStateSchema.extend({
  affectedMemoryIds: z.array(z.number().int().positive()),
})

export type AgentMemoryOut = z.infer<typeof AgentMemorySchema>
export type AgentMemoryViewOut = z.infer<typeof AgentMemoryViewSchema>
export type AgentMemoryStateOut = z.infer<typeof AgentMemoryStateSchema>
export type AgentMemoryMutationStateOut = z.infer<typeof AgentMemoryMutationStateSchema>

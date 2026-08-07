import { z } from 'zod'

export const AgentMemorySchema = z.object({
  id: z.number().int().positive(),
  agent_id: z.string(),
  content: z.string(),
  maintained_by: z.enum(['human', 'agent']),
  created_task_id: z.string().nullable(),
  last_used_task_id: z.string().nullable(),
  last_activated_at: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  deleted_at: z.number().int().nullable(),
})

export const AgentMemoryViewSchema = AgentMemorySchema.extend({
  status: z.enum(['active', 'overflow', 'forgotten']),
  rank: z.number().int().positive().nullable(),
  content_chars: z.number().int().nonnegative(),
})

export const AgentMemoryStateSchema = z.object({
  effective_context: z.object({
    capacity_chars: z.number().int().positive(),
    used_chars: z.number().int().nonnegative(),
  }),
  memories: z.array(AgentMemoryViewSchema),
})

export const AgentMemoryMutationStateSchema = AgentMemoryStateSchema.extend({
  affected_memory_ids: z.array(z.number().int().positive()),
})

export type AgentMemoryOut = z.infer<typeof AgentMemorySchema>
export type AgentMemoryViewOut = z.infer<typeof AgentMemoryViewSchema>
export type AgentMemoryStateOut = z.infer<typeof AgentMemoryStateSchema>
export type AgentMemoryMutationStateOut = z.infer<typeof AgentMemoryMutationStateSchema>

import { z } from 'zod'

const AgentIdSchema = z.string().min(1, '缺少 Agent ID')
const MemoryIdSchema = z.number().int().positive('Memory ID 必须是正整数')
const MemoryContentSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'Memory 内容不能为空',
})

const ActorSchema = z
  .object({
    author_type: z.enum(['agent', 'human']),
    author_id: z.string().nullable().optional(),
    author_task_id: z.string().nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.author_type !== 'agent') return
    if (!data.author_id) {
      ctx.addIssue({ code: 'custom', path: ['author_id'], message: 'Agent 操作必须提供 author_id' })
    }
    if (!data.author_task_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['author_task_id'],
        message: 'Agent 操作必须提供 author_task_id',
      })
    }
  })

const ListProjectionSchema = z.object({
  agent_id: AgentIdSchema,
  include_forgotten: z.boolean().optional(),
})

const MutationBaseSchema = ListProjectionSchema.extend(ActorSchema.shape).superRefine(
  (data, ctx) => {
    if (data.author_type !== 'agent') return
    if (!data.author_id) {
      ctx.addIssue({ code: 'custom', path: ['author_id'], message: 'Agent 操作必须提供 author_id' })
    }
    if (!data.author_task_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['author_task_id'],
        message: 'Agent 操作必须提供 author_task_id',
      })
    }
  },
)

export const MemoryListParamsSchema = ListProjectionSchema.strict()
export const MemoryAddParamsSchema = MutationBaseSchema.safeExtend({
  contents: z.array(MemoryContentSchema).min(1, '至少需要一条 Memory 内容'),
}).strict()
export const MemoryReinforceParamsSchema = MutationBaseSchema.safeExtend({
  ids: z.array(MemoryIdSchema).min(1, '至少需要一个 Memory ID'),
}).strict()
export const MemoryEditParamsSchema = MutationBaseSchema.safeExtend({
  id: MemoryIdSchema,
  content: MemoryContentSchema,
}).strict()
export const MemoryForgetParamsSchema = MutationBaseSchema.safeExtend({
  ids: z.array(MemoryIdSchema).min(1, '至少需要一个 Memory ID'),
}).strict()
export const MemoryRestoreParamsSchema = MutationBaseSchema.safeExtend({
  ids: z.array(MemoryIdSchema).min(1, '至少需要一个 Memory ID'),
}).strict()
export const MemoryPurgeParamsSchema = MutationBaseSchema.safeExtend({
  ids: z.array(MemoryIdSchema).min(1, '至少需要一个 Memory ID'),
}).strict()

export type MemoryListParams = z.infer<typeof MemoryListParamsSchema>
export type MemoryAddParams = z.infer<typeof MemoryAddParamsSchema>
export type MemoryReinforceParams = z.infer<typeof MemoryReinforceParamsSchema>
export type MemoryEditParams = z.infer<typeof MemoryEditParamsSchema>
export type MemoryForgetParams = z.infer<typeof MemoryForgetParamsSchema>
export type MemoryRestoreParams = z.infer<typeof MemoryRestoreParamsSchema>
export type MemoryPurgeParams = z.infer<typeof MemoryPurgeParamsSchema>

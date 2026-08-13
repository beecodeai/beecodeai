import { z } from 'zod'

const AgentIdSchema = z.string().min(1, '缺少 Agent ID')
const MemoryIdSchema = z.number().int().positive('Memory ID 必须是正整数')
const MemoryContentSchema = z.string().refine((value) => value.trim().length > 0, {
  message: 'Memory 内容不能为空',
})

const ActorSchema = z
  .object({
    authorType: z.enum(['agent', 'human']),
    authorId: z.string().nullable().optional(),
    authorTaskId: z.string().nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.authorType !== 'agent') return
    if (!data.authorId) {
      ctx.addIssue({ code: 'custom', path: ['authorId'], message: 'Agent 操作必须提供 authorId' })
    }
    if (!data.authorTaskId) {
      ctx.addIssue({
        code: 'custom',
        path: ['authorTaskId'],
        message: 'Agent 操作必须提供 authorTaskId',
      })
    }
  })

const ListProjectionSchema = z.object({
  agentId: AgentIdSchema,
  includeForgotten: z.boolean().optional(),
})

const MutationBaseSchema = ListProjectionSchema.extend(ActorSchema.shape).superRefine(
  (data, ctx) => {
    if (data.authorType !== 'agent') return
    if (!data.authorId) {
      ctx.addIssue({ code: 'custom', path: ['authorId'], message: 'Agent 操作必须提供 authorId' })
    }
    if (!data.authorTaskId) {
      ctx.addIssue({
        code: 'custom',
        path: ['authorTaskId'],
        message: 'Agent 操作必须提供 authorTaskId',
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

/**
 * Wire inbound params schemas — task CRUD handlers
 *
 * 所有写操作要求调用方明确传入 authorId + authorType，
 * 用于事件溯源时记录操作者身份。
 *
 * - human：Boss 通过 APP 操作
 * - agent：AI Agent 通过 CLI 操作（authorId 为 agent slug）
 * - system：仅 daemon 内部使用（如 comment-delivery 投递失败通知），
 *   外部 API 调用不允许传 system（schema 不接受此值）
 *
 * agent 类型的事件必须传入 authorTaskId（Agent 当前 session 所属 Task），
 * 用于跨 Task 回声过滤和审计。human 类型不需要。
 */

import rrule from 'rrule'

const { rrulestr } = rrule

import { z } from 'zod'

const authorIdField = z.string().min(1, '缺少 authorId')
const authorTypeField = z.enum(['human', 'agent'])
const authorTaskIdField = z.string().optional()

/**
 * agent 事件必须传 authorTaskId（非空 string）。
 * human 事件不校验。
 */
function requireAuthorTaskIdForAgent(
  data: { authorType: string; authorTaskId?: string },
  ctx: z.RefinementCtx,
): void {
  if (data.authorType === 'agent' && (!data.authorTaskId || data.authorTaskId.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'agent 事件必须提供 authorTaskId',
      path: ['authorTaskId'],
    })
  }
}

export const TaskListParamsSchema = z
  .object({
    repoId: z.string().optional(),
    status: z.enum(['open', 'closed']).optional(),
    isRecurring: z.boolean().optional(),
  })
  .strict()
export type TaskListParams = z.infer<typeof TaskListParamsSchema>

export const TaskGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Task ID'),
})
export type TaskGetParams = z.infer<typeof TaskGetParamsSchema>

/** 允许的 FREQ 值（不支持 SECONDLY，性能保护） */
const ALLOWED_FREQ = new Set(['MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'])

/** DTSTART 性能保护：不允许早于 now - 1 天 */
const DTSTART_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * 校验 RRULE 规则字符串（不含 DTSTART）+ dtstart 的组合。
 * 校验通过返回 null，失败返回错误消息。
 */
function validateRruleCombo(recurrenceRule: string, dtstart: number, now: number): string | null {
  const dtstartStr = new Date(dtstart)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z/, 'Z')
  const fullRrule = `DTSTART:${dtstartStr}\nRRULE:${recurrenceRule}`

  let rule: ReturnType<typeof rrulestr>
  try {
    rule = rrulestr(fullRrule)
  } catch {
    return '无效的 RRULE 规则'
  }

  const freqName = rule.options.freq !== undefined ? rruleFreqToName(rule.options.freq) : null
  if (freqName === 'SECONDLY') return '不支持 SECONDLY 频率（性能考虑）'
  if (freqName !== null && !ALLOWED_FREQ.has(freqName)) {
    return `不支持的 FREQ: ${freqName}`
  }

  const interval = rule.options.interval ?? 1
  if (!Number.isInteger(interval) || interval < 1) {
    return 'INTERVAL 必须为 >= 1 的整数'
  }

  if (
    rule.options.count !== undefined &&
    rule.options.count !== null &&
    (!Number.isInteger(rule.options.count) || rule.options.count < 1)
  ) {
    return 'COUNT 必须为 >= 1 的整数'
  }

  // DTSTART 不能太早（性能保护：rule.after() 是 O((now-dtstart)/interval)）
  if (dtstart < now - DTSTART_MAX_AGE_MS) {
    return 'DTSTART 不能早于当前时间 1 天前'
  }

  return null
}

/** rrule FREQ 数值转字符串名 */
function rruleFreqToName(freq: number): string | null {
  const map = ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY', 'MINUTELY', 'SECONDLY']
  return map[freq] ?? null
}

export const TaskCreateParamsSchema = z
  .object({
    repoId: z.string().min(1, '缺少 Repo ID'),
    title: z.string().min(1, '标题不能为空'),
    description: z.string().optional(),
    isRecurring: z.boolean().optional(),
    /** RRULE 规则部分（不含 DTSTART），如 "FREQ=DAILY;INTERVAL=1" */
    recurrenceRule: z.string().nullable().optional(),
    /** 起始时间（UTC epoch ms），与 recurrenceRule 配合使用 */
    dtstart: z.number().int().positive().nullable().optional(),
    recurringAgentIds: z.array(z.string()).optional(),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    // isRecurring=true 时的复合校验
    if (data.isRecurring === true) {
      if (!data.recurringAgentIds || data.recurringAgentIds.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: '重复任务必须指定 agent',
          path: ['recurringAgentIds'],
        })
        return
      }
      // recurrenceRule 存在时（定时触发模式），dtstart 也是必需的
      if (data.recurrenceRule) {
        if (data.dtstart == null) {
          ctx.addIssue({
            code: 'custom',
            message: '定时触发任务必须指定 dtstart',
            path: ['dtstart'],
          })
          return
        }
        // RRULE + dtstart 组合校验
        const error = validateRruleCombo(data.recurrenceRule, data.dtstart, Date.now())
        if (error) {
          ctx.addIssue({
            code: 'custom',
            message: error,
            path: ['recurrenceRule'],
          })
        }
      }
      // recurrenceRule=null 时是"手动触发模式"，不需要 dtstart
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCreateParams = z.infer<typeof TaskCreateParamsSchema>

export const TaskUpdateParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    isRecurring: z.boolean().optional(),
    /** RRULE 规则部分（不含 DTSTART），如 "FREQ=DAILY;INTERVAL=1" */
    recurrenceRule: z.string().nullable().optional(),
    /** 起始时间（UTC epoch ms），与 recurrenceRule 配合使用 */
    dtstart: z.number().int().positive().nullable().optional(),
    recurringAgentIds: z.array(z.string()).optional(),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    // isRecurring=true 时的复合校验
    if (data.isRecurring === true) {
      // 仅当传了 recurringAgentIds 且为空时才报错
      // （更新场景下可能不传，此时保留现有值）
      if (data.recurringAgentIds !== undefined && data.recurringAgentIds.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: '重复任务必须指定 agent',
          path: ['recurringAgentIds'],
        })
        return
      }
      // recurrenceRule 存在时（定时触发模式），dtstart 也是必需的
      if (data.recurrenceRule) {
        if (data.dtstart == null) {
          ctx.addIssue({
            code: 'custom',
            message: '定时触发任务必须指定 dtstart',
            path: ['dtstart'],
          })
          return
        }
        // RRULE + dtstart 组合校验
        const error = validateRruleCombo(data.recurrenceRule, data.dtstart, Date.now())
        if (error) {
          ctx.addIssue({
            code: 'custom',
            message: error,
            path: ['recurrenceRule'],
          })
        }
      }
      // recurrenceRule=null 时是"手动触发模式"，不需要 dtstart
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateParams = z.infer<typeof TaskUpdateParamsSchema>

export const TaskUpdateAutoFollowUpParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    enabled: z.boolean(),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateAutoFollowUpParams = z.infer<typeof TaskUpdateAutoFollowUpParamsSchema>

export const TaskCloseParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    /** 永久关闭（不再自动创建下一个重复实例），仅对重复任务生效 */
    permanent: z.boolean().optional(),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCloseParams = z.infer<typeof TaskCloseParamsSchema>

export const TaskReopenParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskReopenParams = z.infer<typeof TaskReopenParamsSchema>

export const TaskUpdateAgentsParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    add: z.array(z.string()).optional(),
    pause: z.array(z.string()).optional(),
    remove: z.array(z.string()).optional(),
    changes: z
      .array(
        z.discriminatedUnion('action', [
          z.object({ action: z.literal('assign_agent'), agentId: z.string().min(1) }),
          z.object({ action: z.literal('pause_agent'), agentId: z.string().min(1) }),
          z.object({ action: z.literal('resume_agent'), agentId: z.string().min(1) }),
          z.object({ action: z.literal('remove_agent'), agentId: z.string().min(1) }),
          z.object({
            action: z.literal('assign_role'),
            role: z.enum(['executor', 'reviewer']),
            to_agentId: z.string().min(1),
          }),
        ]),
      )
      .optional(),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    if (data.changes !== undefined && data.changes.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'changes 不能为空', path: ['changes'] })
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateAgentsParams = z.infer<typeof TaskUpdateAgentsParamsSchema>

export const TaskGetEventsParamsSchema = z.object({
  taskId: z.string().min(1, '缺少 Task ID'),
  after_id: z.number().optional(),
})
export type TaskGetEventsParams = z.infer<typeof TaskGetEventsParamsSchema>

export const TaskLinkParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    related_taskId: z.string().min(1, '缺少关联 Task ID'),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskLinkParams = z.infer<typeof TaskLinkParamsSchema>

export const TaskTriggerParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskTriggerParams = z.infer<typeof TaskTriggerParamsSchema>

export const TaskCopyParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    target_repoId: z.string().min(1, '缺少目标项目 ID'),
    authorId: authorIdField,
    authorType: authorTypeField,
    authorTaskId: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCopyParams = z.infer<typeof TaskCopyParamsSchema>

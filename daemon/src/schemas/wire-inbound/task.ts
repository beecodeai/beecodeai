/**
 * Wire inbound params schemas — task CRUD handlers
 *
 * 所有写操作要求调用方明确传入 author_id + author_type，
 * 用于事件溯源时记录操作者身份。
 *
 * - human：Boss 通过 APP 操作
 * - agent：AI Agent 通过 CLI 操作（author_id 为 agent slug）
 * - system：仅 daemon 内部使用（如 comment-delivery 投递失败通知），
 *   外部 API 调用不允许传 system（schema 不接受此值）
 *
 * agent 类型的事件必须传入 author_task_id（Agent 当前 session 所属 Task），
 * 用于跨 Task 回声过滤和审计。human 类型不需要。
 */

import rrule from 'rrule'

const { rrulestr } = rrule

import { z } from 'zod'

const authorIdField = z.string().min(1, '缺少 author_id')
const authorTypeField = z.enum(['human', 'agent'])
const authorTaskIdField = z.string().optional()

/**
 * agent 事件必须传 author_task_id（非空 string）。
 * human 事件不校验。
 */
function requireAuthorTaskIdForAgent(
  data: { author_type: string; author_task_id?: string },
  ctx: z.RefinementCtx,
): void {
  if (data.author_type === 'agent' && (!data.author_task_id || data.author_task_id.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'agent 事件必须提供 author_task_id',
      path: ['author_task_id'],
    })
  }
}

export const TaskListParamsSchema = z
  .object({
    repo_id: z.string().optional(),
    status: z.enum(['open', 'closed']).optional(),
    is_recurring: z.boolean().optional(),
    stage: z.string().optional(),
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
    repo_id: z.string().min(1, '缺少 Repo ID'),
    title: z.string().min(1, '标题不能为空'),
    description: z.string().optional(),
    is_recurring: z.boolean().optional(),
    /** RRULE 规则部分（不含 DTSTART），如 "FREQ=DAILY;INTERVAL=1" */
    recurrence_rule: z.string().nullable().optional(),
    /** 起始时间（UTC epoch ms），与 recurrence_rule 配合使用 */
    dtstart: z.number().int().positive().nullable().optional(),
    recurring_agent_ids: z.array(z.string()).optional(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    // is_recurring=true 时的复合校验
    if (data.is_recurring === true) {
      if (!data.recurring_agent_ids || data.recurring_agent_ids.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: '重复任务必须指定 agent',
          path: ['recurring_agent_ids'],
        })
        return
      }
      // recurrence_rule 存在时（定时触发模式），dtstart 也是必需的
      if (data.recurrence_rule) {
        if (data.dtstart == null) {
          ctx.addIssue({
            code: 'custom',
            message: '定时触发任务必须指定 dtstart',
            path: ['dtstart'],
          })
          return
        }
        // RRULE + dtstart 组合校验
        const error = validateRruleCombo(data.recurrence_rule, data.dtstart, Date.now())
        if (error) {
          ctx.addIssue({
            code: 'custom',
            message: error,
            path: ['recurrence_rule'],
          })
        }
      }
      // recurrence_rule=null 时是"手动触发模式"，不需要 dtstart
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCreateParams = z.infer<typeof TaskCreateParamsSchema>

export const TaskUpdateParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    is_recurring: z.boolean().optional(),
    /** RRULE 规则部分（不含 DTSTART），如 "FREQ=DAILY;INTERVAL=1" */
    recurrence_rule: z.string().nullable().optional(),
    /** 起始时间（UTC epoch ms），与 recurrence_rule 配合使用 */
    dtstart: z.number().int().positive().nullable().optional(),
    recurring_agent_ids: z.array(z.string()).optional(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    // is_recurring=true 时的复合校验
    if (data.is_recurring === true) {
      // 仅当传了 recurring_agent_ids 且为空时才报错
      // （更新场景下可能不传，此时保留现有值）
      if (data.recurring_agent_ids !== undefined && data.recurring_agent_ids.length === 0) {
        ctx.addIssue({
          code: 'custom',
          message: '重复任务必须指定 agent',
          path: ['recurring_agent_ids'],
        })
        return
      }
      // recurrence_rule 存在时（定时触发模式），dtstart 也是必需的
      if (data.recurrence_rule) {
        if (data.dtstart == null) {
          ctx.addIssue({
            code: 'custom',
            message: '定时触发任务必须指定 dtstart',
            path: ['dtstart'],
          })
          return
        }
        // RRULE + dtstart 组合校验
        const error = validateRruleCombo(data.recurrence_rule, data.dtstart, Date.now())
        if (error) {
          ctx.addIssue({
            code: 'custom',
            message: error,
            path: ['recurrence_rule'],
          })
        }
      }
      // recurrence_rule=null 时是"手动触发模式"，不需要 dtstart
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateParams = z.infer<typeof TaskUpdateParamsSchema>

export const TaskUpdateAutoFollowUpParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    enabled: z.boolean(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateAutoFollowUpParams = z.infer<typeof TaskUpdateAutoFollowUpParamsSchema>

export const TaskCloseParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    /** 永久关闭（不再自动创建下一个重复实例），仅对重复任务生效 */
    permanent: z.boolean().optional(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCloseParams = z.infer<typeof TaskCloseParamsSchema>

export const TaskReopenParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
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
          z.object({ action: z.literal('assign_agent'), agent_id: z.string().min(1) }),
          z.object({ action: z.literal('pause_agent'), agent_id: z.string().min(1) }),
          z.object({ action: z.literal('resume_agent'), agent_id: z.string().min(1) }),
          z.object({ action: z.literal('remove_agent'), agent_id: z.string().min(1) }),
          z.object({
            action: z.literal('assign_role'),
            role: z.enum(['executor', 'reviewer']),
            to_agent_id: z.string().min(1),
          }),
        ]),
      )
      .optional(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine((data, ctx) => {
    if (data.changes !== undefined && data.changes.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'changes 不能为空', path: ['changes'] })
    }
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateAgentsParams = z.infer<typeof TaskUpdateAgentsParamsSchema>

export const TaskGetEventsParamsSchema = z.object({
  task_id: z.string().min(1, '缺少 Task ID'),
  after_id: z.number().optional(),
})
export type TaskGetEventsParams = z.infer<typeof TaskGetEventsParamsSchema>

export const TaskLinkParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    related_task_id: z.string().min(1, '缺少关联 Task ID'),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskLinkParams = z.infer<typeof TaskLinkParamsSchema>

export const TaskUpdateStageParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    /** 目标阶段 slug；null 表示清除阶段（设为未设置状态） */
    stage: z.string().nullable(),
    /** 自定义评论（覆盖阶段的 auto_comment） */
    comment: z.string().optional(),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskUpdateStageParams = z.infer<typeof TaskUpdateStageParamsSchema>

export const TaskTriggerParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskTriggerParams = z.infer<typeof TaskTriggerParamsSchema>

export const TaskCopyParamsSchema = z
  .object({
    id: z.string().min(1, '缺少 Task ID'),
    target_repo_id: z.string().min(1, '缺少目标项目 ID'),
    author_id: authorIdField,
    author_type: authorTypeField,
    author_task_id: authorTaskIdField,
  })
  .superRefine(requireAuthorTaskIdForAgent)
export type TaskCopyParams = z.infer<typeof TaskCopyParamsSchema>

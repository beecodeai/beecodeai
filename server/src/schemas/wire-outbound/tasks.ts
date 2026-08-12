/**
 * Wire outbound — task CRUD 返回值 schema
 *
 * 校验 listTasks/getTask/createTask/updateTask 等出口。
 * 形状与 src/db/tasks.ts TaskRow 对齐。
 */

import { z } from 'zod'
import { WORKFLOW_STAGES } from '../../services/task-workflow'

export const TaskRowSchema = z.object({
  id: z.string(),
  num: z.number(),
  repo_id: z.string(),
  title: z.string(),
  description: z.string(),
  status: z.enum(['open', 'closed']),
  agent_ids: z.array(z.string()),
  last_event_id: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  closed_at: z.number().nullable(),
  is_recurring: z.boolean(),
  recurrence_rule: z.string().nullable(),
  dtstart: z.number().nullable(),
  last_triggered_at: z.number().nullable(),
  recurring_agent_ids: z.array(z.string()),
  next_run_at: z.number().nullable(),
  /** 固定六阶段 Workflow 的有效阶段。 */
  workflow_stage: z.enum(WORKFLOW_STAGES),
  /** Boss 显式开启的 break-glass 特权。 */
  privileged_mode: z.boolean().optional().default(false),
  /** 暂停的 agent ID 列表，与 agent_ids 互斥 */
  paused_agent_ids: z.array(z.string()).optional().default([]),
  /** 当前执行职责持有人；null 仅表示 Task 没有成员 */
  executor_agent_id: z.string().nullable().optional().default(null),
  /** 当前审查职责持有人；null 仅表示 Task 没有成员 */
  reviewer_agent_id: z.string().nullable().optional().default(null),
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credential_ids: z.array(z.string()).optional().default([]),
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referenced_repo_ids: z.array(z.string()).optional().default([]),
  auto_follow_up_enabled: z.boolean().optional().default(false),
  auto_follow_up_last_activity_at: z.number().nullable().optional().default(null),
})

export type TaskRowOut = z.infer<typeof TaskRowSchema>

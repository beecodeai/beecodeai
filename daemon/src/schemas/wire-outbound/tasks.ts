/**
 * Wire outbound — task CRUD 返回值 schema
 *
 * 校验 listTasks/getTask/createTask/updateTask 等出口。
 * 形状与 src/db/tasks.ts TaskRow 对齐。
 */

import { z } from 'zod'
import { WORKFLOW_STAGES } from '../../services/task-workflow'

export const TaskRowSchema = z.object({
  id: z.number().int().positive(),
  repoId: z.number().int().positive().safe(),
  title: z.string(),
  description: z.string(),
  status: z.enum(['open', 'closed']),
  agentIds: z.array(z.number().int().positive().safe()),
  lastEventId: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  closedAt: z.number().nullable(),
  isRecurring: z.boolean(),
  isPinned: z.boolean().optional().default(false),
  recurrenceRule: z.string().nullable(),
  dtstart: z.number().nullable(),
  lastTriggeredAt: z.number().nullable(),
  recurringAgentIds: z.array(z.number().int().positive().safe()),
  nextRunAt: z.number().nullable(),
  /** 固定五阶段 Workflow 的有效阶段。 */
  workflowStage: z.enum(WORKFLOW_STAGES),
  /** Boss 显式开启的 break-glass 特权。 */
  privilegedMode: z.boolean().optional().default(false),
  /** 暂停的 agent ID 列表，与 agentIds 互斥 */
  pausedAgentIds: z.array(z.number().int().positive().safe()).optional().default([]),
  /** 当前执行职责持有人；null 仅表示 Task 没有成员 */
  executorAgentId: z.number().int().positive().safe().nullable().optional().default(null),
  /** 当前审查职责持有人；null 仅表示 Task 没有成员 */
  reviewerAgentId: z.number().int().positive().safe().nullable().optional().default(null),
  /** 任务引用的 credential ID 列表（从 markdown mention 解析投影，去重） */
  credentialIds: z.array(z.number().int().positive().safe()).optional().default([]),
  /** 任务引用的 repo ID 列表（从 markdown mention 解析投影，去重） */
  referencedRepoIds: z.array(z.number().int().positive().safe()).optional().default([]),
  autoFollowUpEnabled: z.boolean().optional().default(false),
  autoFollowUpLastActivityAt: z.number().nullable().optional().default(null),
})

export type TaskRowOut = z.infer<typeof TaskRowSchema>

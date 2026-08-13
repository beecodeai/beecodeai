/**
 * First prompt 构建 — 任务上下文 header + 首批事件格式化
 *
 * 负责：
 * - FirstPromptContext 类型定义
 * - Workflow 阶段解析
 * - buildFirstPrompt：拼接任务 context header + formatBatch
 *
 * 从 event-formatter.ts 中拆出，减少单文件行数。
 */
import type { TaskEvent } from '../schemas/task-events'
import { formatBatch } from './event-formatter'
import { getEffectiveWorkflowStage } from './task-workflow'

export interface FirstPromptContext {
  task: {
    id: string
    title: string
    description?: string
    workflow_stage?: string | null
    privileged_mode?: boolean
    is_recurring?: boolean
    recurrence_rule?: string | null
    executor_agent_id?: string | null
    reviewer_agent_id?: string | null
    agent_ids?: string[]
  }
  /** 是否为恢复 session（SDK resume 已恢复完整对话历史）。true 时 consumeEvents 跳过 buildFirstPrompt */
  isResume?: boolean
}

const WORKFLOW_STAGE_LABELS: Record<string, string> = {
  discussing: '讨论',
  proposed: '提案',
  developing: '实施',
  reviewing: '审查',
  acceptance: '验收',
  done: '完成',
}

/** 格式化为 "slug（标签）"；未知 slug 只返回原值 */
function formatStageLabel(stage: string, labels: Record<string, string>): string {
  const label = labels[stage]
  return label ? `${stage}（${label}）` : stage
}

interface StageHint {
  /** 重复/定时任务显示；普通任务为 null（不输出任务类型行） */
  taskType: string | null
  workflowStageText: string
  /** discussing/developing 的阶段规则引用行；其余阶段为 null */
  stageRuleText: string | null
}

/**
 * 解析任务阶段提示。
 *
 * Workflow 空值按任务类型解析默认值（重复/定时 → developing，普通 → discussing）。
 * 始终返回有效结果：缺字段（Partial）也退化为"普通任务 + discussing"，避免调用方忘传字段时
 * 静默回到"无阶段信息"状态。
 */
function resolveStageHint(task: FirstPromptContext['task']): StageHint {
  const isRecurring = task.is_recurring === true
  const workflowStage = getEffectiveWorkflowStage({
    workflow_stage: task.workflow_stage ?? null,
    is_recurring: isRecurring,
  })

  const taskType = !isRecurring
    ? null
    : task.recurrence_rule
      ? '重复任务（定时触发）'
      : '重复任务（手动触发）'

  const stageRuleText =
    workflowStage === 'discussing'
      ? '按系统提示词的讨论阶段规则执行。'
      : workflowStage === 'developing'
        ? '按系统提示词的实施阶段规则执行。'
        : null

  return {
    taskType,
    workflowStageText: formatStageLabel(workflowStage, WORKFLOW_STAGE_LABELS),
    stageRuleText,
  }
}

/**
 * 构建 session 的第一批事件提示词。
 *
 * 头部（## 当前任务）保留 Markdown 风格，便于人类阅读。
 * 事件流部分用 XML（写法 C：属性 + CDATA），便于 LLM 识别边界。
 *
 * Agent 身份、Repo 信息、工具指南等已在系统提示词中，此处不重复。
 */
export function buildFirstPrompt(
  events: TaskEvent[],
  selfAgentId: string,
  ctx: FirstPromptContext,
  isSoleAgent = false,
  attachmentPaths?: Readonly<Record<string, string>>,
): string {
  const { task } = ctx
  const stageHint = resolveStageHint(task)

  const lines = ['## 当前任务', '', `- **任务 ID**: ${task.id}`, `- **标题**: ${task.title}`]
  if (task.description) {
    lines.push(`- **描述**: ${task.description}`)
  }
  if (stageHint.taskType) {
    lines.push(`- **任务类型**: ${stageHint.taskType}`)
  }
  lines.push(`- **流程阶段**: ${stageHint.workflowStageText}`)
  lines.push(`- **特权模式**: ${task.privileged_mode ? '已开启' : '未开启'}`)
  if (stageHint.stageRuleText) {
    lines.push(`- **阶段规则**: ${stageHint.stageRuleText}`)
  }
  if (task.executor_agent_id || task.reviewer_agent_id) {
    lines.push(
      `- **当前任务职责**：executor=${task.executor_agent_id ?? '未分配'}；reviewer=${task.reviewer_agent_id ?? '未分配'}。`,
    )
    const roles = [
      task.executor_agent_id === selfAgentId ? '执行者' : null,
      task.reviewer_agent_id === selfAgentId ? '审查者' : null,
    ].filter((role): role is string => role !== null)
    lines.push(`- **你当前担任**：${roles.length > 0 ? roles.join('、') : '无职责'}。`)
    if (task.privileged_mode && task.executor_agent_id === selfAgentId) {
      lines.push('- **当前权限**：你因担任 executor 获得特权权限；职责换人后权限立即转移。')
    }
  }
  const header = lines.join('\n')

  const eventsText = formatBatch(events, selfAgentId, isSoleAgent, attachmentPaths)
  return eventsText ? `${header}\n\n---\n\n${eventsText}` : header
}

/**
 * First prompt 构建 — 任务上下文 header + 首批事件格式化
 *
 * 负责：
 * - FirstPromptContext 类型定义
 * - Stage 解析（resolveStageHint / formatStageLabel）
 * - buildFirstPrompt：拼接任务 context header + formatBatch
 *
 * 从 event-formatter.ts 中拆出，减少单文件行数。
 */
import type { TaskRow } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import {
  buildCredentialSection,
  buildRepoCredentialSection,
  type CredentialContextMap,
} from './event-credential-context'
import { formatBatch } from './event-formatter'
import {
  buildReferencedRepoSectionFromIds,
  type ReferencedRepoContextMap,
} from './event-referenced-repo-context'
import { getEffectiveWorkflowStage } from './task-workflow'

export interface FirstPromptContext {
  task: Pick<TaskRow, 'id' | 'title'> &
    Partial<
      Pick<
        TaskRow,
        | 'stage'
        | 'workflow_stage'
        | 'is_recurring'
        | 'recurrence_rule'
        | 'description'
        | 'executor_agent_id'
        | 'reviewer_agent_id'
      >
    >
  /** repo 关联的凭据 ID 列表（无需在任务中 @ 即默认可用） */
  repoCredentialIds?: string[]
  /** 任务级 credential ID 列表（从 markdown mention 投影到 tasks.credential_ids） */
  taskCredentialIds?: string[]
  /** 任务级 referenced repo ID 列表（从 markdown mention 投影到 tasks.referenced_repo_ids） */
  taskReferencedRepoIds?: string[]
  /** 是否为恢复 session（SDK resume 已恢复完整对话历史）。true 时 consumeEvents 跳过 buildFirstPrompt */
  isResume?: boolean
}

const LEGACY_STAGE_LABELS: Record<string, string> = {
  discussing: '讨论',
  developing: '实施',
  reviewing: '代码审查',
  prmerge: '等待合并',
  done: '完成',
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
  legacyStageText: string
  /** discussing/developing 的阶段规则引用行；reviewing/prmerge/done 为 null */
  stageRuleText: string | null
}

/**
 * 解析任务阶段提示。
 *
 * 有效 stage = task.stage（显式最权威）?? 按任务类型默认（重复/定时 → developing，普通 → discussing）。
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
    legacyStageText: task.stage ? formatStageLabel(task.stage, LEGACY_STAGE_LABELS) : '(无)',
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
  dsContexts?: CredentialContextMap,
  repoContexts?: ReferencedRepoContextMap,
  isSoleAgent = false,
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
  lines.push(`- **兼容阶段**: ${stageHint.legacyStageText}`)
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
  }
  const header = lines.join('\n')

  // repo 关联凭据：与评论临时 @ 的 credential 节点格式一致，包裹在 <repo-credentials> 容器内
  const repoDsSection = buildRepoCredentialSection(ctx.repoCredentialIds ?? [], task.id)
  // 任务级 credential（从 markdown mention 投影），包裹在 <task-credentials> 内
  const taskDsSection = buildCredentialSection(
    ctx.taskCredentialIds ?? [],
    task.id,
    'task-credentials',
  )

  // 任务级 referenced repo（从 markdown mention 投影），用于首提示告知 Agent 可用代码库路径
  const taskRefReposSection = buildReferencedRepoSectionFromIds(
    ctx.taskReferencedRepoIds ?? [],
    task.id,
  )

  const extraSections = [repoDsSection, taskDsSection, taskRefReposSection]
    .filter(Boolean)
    .join('\n')

  const eventsText = formatBatch(events, selfAgentId, dsContexts, repoContexts, isSoleAgent)
  if (eventsText) {
    return extraSections
      ? `${header}\n\n${extraSections}\n\n---\n\n${eventsText}`
      : `${header}\n\n---\n\n${eventsText}`
  }
  return extraSections ? `${header}\n\n${extraSections}` : header
}

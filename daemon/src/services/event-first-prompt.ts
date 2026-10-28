/**
 * First prompt 构建 — 首条用户提示词模板渲染 + 首批事件格式化
 *
 * 负责：
 * - FirstPromptContext 类型定义
 * - Workflow 阶段解析
 * - buildRepoContext：代码库事实列表
 * - buildFirstPrompt：组装六个插槽值，渲染 first-prompt.md 模板
 *
 * 从 event-formatter.ts 中拆出，减少单文件行数。
 */
import { readFileSync } from 'node:fs'
import Mustache from 'mustache'
import type { TaskEvent } from '../schemas/task-events'
import { formatMentionLink } from '../utils/markdown-link'
import type { EventDeliveryContext } from './event-delivery-context'
import { cdata, formatBatch } from './event-formatter'
import type { OpeningHistoryOmission } from './opening-history-selector'
import { getEffectiveWorkflowStage } from './task-workflow'

const firstPromptTemplate =
  typeof Bun === 'undefined'
    ? readFileSync(new URL('./first-prompt.md', import.meta.url), 'utf8')
    : (await import('./first-prompt.md', { with: { type: 'text' } })).default

export interface FirstPromptAgent {
  id: number
  name: string
  description: string
}

export interface FirstPromptRepo {
  id: number
  name: string
  repoType: string
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
}

export interface FirstPromptContext {
  task: {
    id: number
    title: string
    description?: string
    workflowStage?: string | null
    privilegedMode?: boolean
    isRecurring?: boolean
    recurrenceRule?: string | null
    executorAgentId?: number | null
    reviewerAgentId?: number | null
    agentIds?: number[]
    parentTaskId?: number | null
    parentTitle?: string | null
    childTasks?: { id: number; title: string }[]
  }
  agent: FirstPromptAgent
  repo: FirstPromptRepo
  /** 任务所属团队；无库任务也必须让 Agent 知道自己在哪个团队。 */
  team: { id: number; name: string; description: string | null }
  /** Agent Memory + Repo Memory 渲染后的 XML 块；为空时省略"## 你的记忆"节 */
  agentMemory?: string
  /** 代码库准备失败时的提示行 */
  repoPreparationWarning?: string
  /** 是否为恢复 session（SDK resume 已恢复完整对话历史）。true 时 consumeEvents 跳过 buildFirstPrompt */
  isResume?: boolean
  deliveryContext?: EventDeliveryContext
  /** 目标 C：本会话可用凭证（catalog 顺序）；渲染为单个 <credentials> 块。 */
  credentialIds?: number[]
  taskCredentialIds?: number[]
  referencedRepoIds?: number[]
}

const WORKFLOW_STAGE_LABELS: Record<string, string> = {
  discussing: '讨论',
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

function formatAgentIdentity(
  agentId: number | null | undefined,
  agentNames?: ReadonlyMap<number, string>,
): string {
  if (agentId === null || agentId === undefined) return '未分配'
  return formatMentionLink(agentNames?.get(agentId) ?? '未知 Agent', 'agent', agentId)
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
  const isRecurring = task.isRecurring === true
  const workflowStage = getEffectiveWorkflowStage({
    workflowStage: task.workflowStage ?? null,
    isRecurring: isRecurring,
  })

  const taskType = !isRecurring
    ? null
    : task.recurrenceRule
      ? '重复任务（定时触发）'
      : '重复任务（手动触发）'

  const stageRuleText =
    workflowStage === 'discussing'
      ? '按系统提示词的讨论阶段规则执行；未获负责人批准（执行 `confirm` 动作）前不得实施，任务描述和普通评论都不代表批准。'
      : workflowStage === 'developing'
        ? '按系统提示词的实施阶段规则执行。'
        : null

  return {
    taskType,
    workflowStageText: formatStageLabel(workflowStage, WORKFLOW_STAGE_LABELS),
    stageRuleText,
  }
}

export function buildRepoContext(
  repo: FirstPromptRepo,
  team: { id: number; name: string; description: string | null },
  preparationWarning?: string,
): string {
  // 团队是任务归属与记忆注入的锚点；无库任务也必须知道自己在哪个团队。
  const lines: string[] = [`- **团队**: ${formatMentionLink(team.name, 'team', team.id)}`]
  if (repo.repoType === 'empty') {
    lines.push('- **代码来源**: 无（临时目录）')
    lines.push(
      '- **工作方式**: 当前 Task/Agent 工作目录是临时工作区，没有自动克隆的代码库；请直接在当前目录工作。',
    )
  } else if (repo.repoType === 'local_path') {
    lines.push(`- **代码库**: ${formatMentionLink(repo.name, 'repo', repo.id)}`)
    lines.push('- **代码来源**: 本地路径')
    lines.push(`- **本地路径**: ${repo.localPath || '(未配置)'}`)
    lines.push(
      '- **工作方式**: Runtime 从当前 Task/Agent 工作目录启动；需要操作上述代码时，请自行切换到该路径。该路径不由 BeeCodeAI 创建或清理。',
    )
  } else {
    lines.push(`- **代码库**: ${formatMentionLink(repo.name, 'repo', repo.id)}`)
    lines.push('- **代码来源**: Git 仓库')
    lines.push(`- **Git URL**: ${repo.gitUrl || '(未配置)'}`)
    lines.push(`- **默认分支**: ${repo.branch}`)
    if (!preparationWarning) {
      lines.push('- **工作方式**: 代码已准备在当前 Task/Agent 工作目录，Runtime 从仓库根目录启动。')
    }
  }
  if (repo.subdirectory) {
    lines.push(`- **建议工作子目录**: ${repo.subdirectory}`)
    lines.push('- **进入方式**: 如本次任务涉及该子目录，请自行进入。')
  }
  if (preparationWarning) {
    lines.push(`- **准备状态**: ${preparationWarning}`)
    lines.push('- **工作方式**: 代码库未就绪，当前工作目录可能是空目录或旧内容；请先确认再操作。')
  }
  // 描述是自由文本：放在字段列表之后，用 CDATA 保住原文的 Markdown 标题和列表。
  const blocks = [
    team.description ? `<team-description>\n${cdata(team.description)}\n</team-description>` : '',
    repo.description ? `<repo-description>\n${cdata(repo.description)}\n</repo-description>` : '',
  ].filter(Boolean)
  return [lines.join('\n'), ...blocks].join('\n\n')
}

/**
 * 构建 session 的第一批事件提示词：渲染 first-prompt.md 模板。
 *
 * 六个插槽：AGENT_IDENTITY（身份句 + 描述块）、EFFECTIVE_MEMORY（memory_scope XML 块）、
 * REPO_CONTEXT（代码库事实列表 + 团队/代码库描述块）、TASK_HEADER（"## 当前任务"字段列表 + 任务描述块）、
 * TASK_RESOURCES（凭证 XML）、TASK_EVENTS（formatBatch 事件 XML）。
 *
 * 头部（## 标题）保留 Markdown 风格，便于人类阅读。
 * 事件流部分用 XML（写法 C：属性 + CDATA），便于 LLM 识别边界。
 */
export function buildFirstPrompt(
  events: TaskEvent[],
  selfAgentId: number,
  ctx: FirstPromptContext,
  isSoleAgent = false,
  openingHistoryOmissions: readonly OpeningHistoryOmission[] = [],
): string {
  const { task, agent, repo } = ctx
  const stageHint = resolveStageHint(task)

  const agentIdentity = [
    `你的名字是 ${formatMentionLink(agent.name, 'agent', agent.id)}，当前任务里的 Agent 分身。`,
    agent.description
      ? `<agent-description>\n${cdata(agent.description)}\n</agent-description>`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  const lines = [`- **任务 ID**: ${task.id}`, `- **标题**: ${task.title}`]
  if (task.parentTaskId != null && task.parentTitle) {
    lines.push(`- **父任务**: ${formatMentionLink(task.parentTitle, 'task', task.parentTaskId)}`)
  }
  if (task.childTasks && task.childTasks.length > 0) {
    lines.push('- **子任务**:')
    for (const child of task.childTasks) {
      lines.push(`  - ${formatMentionLink(child.title, 'task', child.id)}`)
    }
  }
  if (stageHint.taskType) {
    lines.push(`- **任务类型**: ${stageHint.taskType}`)
  }
  lines.push(`- **流程阶段**: ${stageHint.workflowStageText}`)
  lines.push(`- **特权模式**: ${task.privilegedMode ? '已开启' : '未开启'}`)
  if (stageHint.stageRuleText) {
    lines.push(`- **阶段规则**: ${stageHint.stageRuleText}`)
  }
  if (task.executorAgentId || task.reviewerAgentId) {
    lines.push('- **当前任务职责**：')
    lines.push(
      `  - executor：${formatAgentIdentity(task.executorAgentId, ctx.deliveryContext?.agentNames)}`,
    )
    lines.push(
      `  - reviewer：${formatAgentIdentity(task.reviewerAgentId, ctx.deliveryContext?.agentNames)}`,
    )
    const roles = [
      task.executorAgentId === selfAgentId ? '执行者' : null,
      task.reviewerAgentId === selfAgentId ? '审查者' : null,
    ].filter((role): role is string => role !== null)
    lines.push(`- **你当前担任**：${roles.length > 0 ? roles.join('、') : '无职责'}。`)
    if (task.privilegedMode && task.executorAgentId === selfAgentId) {
      lines.push(
        '- **当前权限**：你因担任 executor 获得特权权限；职责换人或负责人转交后特权自动关闭，需负责人重新开启。',
      )
    }
  }
  // 描述是自由文本：放在字段列表之后，内容原样保留在 CDATA 里，不参与字段缩进。
  if (task.description) {
    lines.push('', '<task-description>', cdata(task.description), '</task-description>')
  }
  const taskHeader = lines.join('\n')

  const formatCredentials = (credentialIds: number[]) =>
    credentialIds
      .map((credentialId) => ctx.deliveryContext?.credentials.get(credentialId))
      .filter((node): node is string => Boolean(node))
      .join('\n')
  const credentials = formatCredentials(ctx.credentialIds ?? ctx.taskCredentialIds ?? [])
  const referencedRepos = (ctx.referencedRepoIds ?? [])
    .map((repoId) => ctx.deliveryContext?.referencedRepos.get(repoId))
    .filter((node): node is string => Boolean(node))
    .join('\n')
  const eventsText = formatBatch(
    events,
    selfAgentId,
    isSoleAgent,
    ctx.deliveryContext,
    openingHistoryOmissions,
  )
  const sections = [
    credentials ? `<credentials>\n${credentials}\n</credentials>` : '',
    referencedRepos ? `<referenced-repos>\n${referencedRepos}\n</referenced-repos>` : '',
  ].filter(Boolean)
  return Mustache.render(firstPromptTemplate, {
    AGENT_IDENTITY: agentIdentity,
    EFFECTIVE_MEMORY: ctx.agentMemory ?? '',
    REPO_CONTEXT: buildRepoContext(repo, ctx.team, ctx.repoPreparationWarning),
    TASK_HEADER: taskHeader,
    TASK_RESOURCES: sections.join('\n\n'),
    TASK_EVENTS: eventsText,
  })
}

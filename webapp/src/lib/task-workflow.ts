/** 任务卡机制的新阶段（4 值）；`reviewing` 只作 legacy 只读展示，不进 WORKFLOW_STAGES。 */
export const WORKFLOW_STAGES = ['discussing', 'developing', 'acceptance', 'done'] as const

export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

/** 历史只读阶段：closed 遗留任务的 reviewing，只展示、不参与 4 步高亮。 */
export const LEGACY_WORKFLOW_STAGES = ['reviewing'] as const
export type LegacyWorkflowStage = (typeof LEGACY_WORKFLOW_STAGES)[number]
export type AnyWorkflowStage = WorkflowStage | LegacyWorkflowStage

export const WORKFLOW_ACTIONS = [
  'proposal',
  'acceptance',
  'accept',
  'confirm',
  'reject',
  'rediscuss',
  'end',
  'enter-privileged',
  'exit-privileged',
] as const

export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number]

/** 流程动作的提交形态：card=评论正文卡；reaction=轻信号；task=任务级 workflow_action。 */
export type WorkflowActionForm = 'card' | 'reaction' | 'task'

export const WORKFLOW_ACTION_FORMS: Record<WorkflowAction, WorkflowActionForm> = {
  proposal: 'card',
  acceptance: 'card',
  accept: 'reaction',
  confirm: 'task',
  reject: 'task',
  rediscuss: 'task',
  end: 'task',
  'enter-privileged': 'task',
  'exit-privileged': 'task',
}

/** accept 必须为空内容；其余动作正文对 human 可选、对 Agent 必填。 */
export function isHumanWorkflowContentOptional(action: WorkflowAction): boolean {
  return action !== 'accept' && WORKFLOW_ACTIONS.includes(action)
}

export const WORKFLOW_STAGE_LABELS: Record<AnyWorkflowStage, string> = {
  discussing: '讨论',
  developing: '实施',
  acceptance: '验收',
  done: '完成',
  reviewing: '审查（旧）',
}

export const WORKFLOW_ACTION_LABELS: Record<WorkflowAction, string> = {
  proposal: '提交提案',
  acceptance: '提交验收',
  accept: '审查通过',
  confirm: '确认',
  reject: '退回实施',
  rediscuss: '回到讨论',
  end: '结束流程',
  'enter-privileged': '开启特权',
  'exit-privileged': '关闭特权',
}

/**
 * 动作文案：confirm 按发生时的阶段区分「批准实施 / 验收通过」；reject 固定「退回实施」。
 * 与 server workflowActionLabel、daemon formatter 同源。
 */
export function workflowActionLabel(
  action: WorkflowAction,
  stage?: AnyWorkflowStage | null,
): string {
  if (action === 'confirm') {
    if (stage === 'acceptance') return '验收通过'
    if (stage === 'discussing') return '批准实施'
  }
  if (action === 'reject') return '退回实施'
  return WORKFLOW_ACTION_LABELS[action] ?? action
}

/** owner 动作的阶段投影：只由（动作 + 阶段）决定，与 server 的 isStageAllowed 一致。 */
const BOSS_ACTIONS: Partial<Record<WorkflowStage, readonly WorkflowAction[]>> = {
  discussing: ['confirm', 'end'],
  developing: ['rediscuss', 'end'],
  acceptance: ['confirm', 'reject', 'rediscuss'],
  done: ['rediscuss'],
}

export function getBossWorkflowActions(
  stage: AnyWorkflowStage,
  privilegedMode?: boolean,
  canEnterPrivileged = false,
): readonly WorkflowAction[] {
  const actions =
    (BOSS_ACTIONS as Partial<Record<AnyWorkflowStage, readonly WorkflowAction[]>>)[stage] ?? []
  if (privilegedMode === undefined) return actions
  if (stage === 'done' && !privilegedMode) return actions
  if (privilegedMode) return [...actions, 'exit-privileged']
  return canEnterPrivileged ? [...actions, 'enter-privileged'] : actions
}

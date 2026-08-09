export const WORKFLOW_STAGES = [
  'discussing',
  'proposed',
  'developing',
  'reviewing',
  'acceptance',
  'done',
] as const

export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

export const WORKFLOW_ACTIONS = [
  'propose',
  'request-revision',
  'approve-proposal',
  'request-review',
  'request-changes',
  'approve-for-acceptance',
  'reject',
  'accept',
  'rediscuss',
  'end',
  'enter-privileged',
  'exit-privileged',
] as const

export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number]

const HUMAN_OPTIONAL_CONTENT_ACTIONS: readonly WorkflowAction[] = [
  'approve-proposal',
  'accept',
  'end',
  'enter-privileged',
  'exit-privileged',
]

export function isHumanWorkflowContentOptional(action: WorkflowAction): boolean {
  return HUMAN_OPTIONAL_CONTENT_ACTIONS.includes(action)
}

export const WORKFLOW_STAGE_LABELS: Record<WorkflowStage, string> = {
  discussing: '讨论',
  proposed: '提案',
  developing: '实施',
  reviewing: '审查',
  acceptance: '验收',
  done: '完成',
}

export const WORKFLOW_ACTION_LABELS: Record<WorkflowAction, string> = {
  propose: '提交方案',
  'request-revision': '退回讨论',
  'approve-proposal': '批准实施',
  'request-review': '提交成果',
  'request-changes': '要求修改',
  'approve-for-acceptance': '提交验收',
  reject: '退回实施',
  accept: '验收完成',
  rediscuss: '重新讨论',
  end: '结束任务',
  'enter-privileged': '开启特权',
  'exit-privileged': '关闭特权',
}

const BOSS_ACTIONS: Partial<Record<WorkflowStage, readonly WorkflowAction[]>> = {
  discussing: ['end'],
  proposed: ['request-revision', 'approve-proposal', 'end'],
  developing: ['rediscuss', 'end'],
  reviewing: ['rediscuss', 'end'],
  acceptance: ['reject', 'accept', 'rediscuss', 'end'],
  done: ['rediscuss'],
}

const ACTION_TARGETS: Record<WorkflowAction, WorkflowStage> = {
  propose: 'proposed',
  'request-revision': 'discussing',
  'approve-proposal': 'developing',
  'request-review': 'reviewing',
  'request-changes': 'developing',
  'approve-for-acceptance': 'acceptance',
  reject: 'developing',
  accept: 'done',
  rediscuss: 'discussing',
  end: 'done',
  'enter-privileged': 'discussing',
  'exit-privileged': 'discussing',
}

export function getBossWorkflowActions(
  stage: WorkflowStage,
  privilegedMode?: boolean,
): readonly WorkflowAction[] {
  const actions = BOSS_ACTIONS[stage] ?? []
  if (privilegedMode === undefined) return actions
  if (stage === 'done' && !privilegedMode) return actions
  return [...actions, privilegedMode ? 'exit-privileged' : 'enter-privileged']
}

export function getWorkflowActionTarget(
  action: WorkflowAction,
  currentStage: WorkflowStage = 'discussing',
): WorkflowStage {
  if (action === 'enter-privileged' || action === 'exit-privileged') return currentStage
  return ACTION_TARGETS[action]
}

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
] as const

export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number]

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
}

const BOSS_ACTIONS: Partial<Record<WorkflowStage, readonly WorkflowAction[]>> = {
  proposed: ['request-revision', 'approve-proposal'],
  developing: ['rediscuss'],
  reviewing: ['rediscuss'],
  acceptance: ['reject', 'accept', 'rediscuss'],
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
}

export function getBossWorkflowActions(stage: WorkflowStage): readonly WorkflowAction[] {
  return BOSS_ACTIONS[stage] ?? []
}

export function getWorkflowActionTarget(action: WorkflowAction): WorkflowStage {
  return ACTION_TARGETS[action]
}

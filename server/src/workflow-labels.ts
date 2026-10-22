/** Workflow 动作的单一来源；取值与 webapp/src/lib/task-workflow.ts 一致（由 workflow-labels.test.ts 断言）。 */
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

/** 任务卡机制的新阶段（4 值）：discussing / developing / acceptance / done。 */
export const WORKFLOW_STAGES = ['discussing', 'developing', 'acceptance', 'done'] as const
export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

/** 旧模型遗留阶段：closed 任务只读展示，写路径拒绝。 */
export const LEGACY_WORKFLOW_STAGES = ['reviewing'] as const
export type LegacyWorkflowStage = (typeof LEGACY_WORKFLOW_STAGES)[number]
export type AnyWorkflowStage = WorkflowStage | LegacyWorkflowStage

/** 卡动作：executor 提交的、带正文的给 human 的卡。 */
export const CARD_ACTIONS = ['proposal', 'acceptance'] as const
export type CardAction = (typeof CARD_ACTIONS)[number]

/** 单形态动作的事件形状；reject 不入表（reviewer=comment、owner=workflow_action，由 applyWorkflow 选）。 */
export const WORKFLOW_EVENT_TYPE: Readonly<
  Record<Exclude<WorkflowAction, 'reject'>, 'comment' | 'reaction' | 'workflow_action'>
> = {
  proposal: 'comment',
  acceptance: 'comment',
  accept: 'reaction',
  confirm: 'workflow_action',
  rediscuss: 'workflow_action',
  end: 'workflow_action',
  'enter-privileged': 'workflow_action',
  'exit-privileged': 'workflow_action',
}

/** 旧模型被替换掉的动作值：读取历史事件时置空（按汇报卡）。 */
export const OBSOLETE_WORKFLOW_ACTIONS = new Set<string>([
  'approve-proposal',
  'request-review',
  'request-changes',
  'approve-for-acceptance',
])

/** Workflow 动作/阶段的中文标签，取值与 webapp/src/lib/task-workflow.ts 一致（由 workflow-labels.test.ts 断言）。 */
export const WORKFLOW_ACTION_LABELS: Readonly<Record<WorkflowAction, string>> = {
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

export const WORKFLOW_STAGE_LABELS: Readonly<Record<AnyWorkflowStage, string>> = {
  discussing: '讨论',
  developing: '实施',
  acceptance: '验收',
  done: '完成',
  // legacy：closed 遗留任务只读展示。
  reviewing: '审查（旧）',
}

/**
 * 动作文案：confirm 按发生时的阶段区分「批准实施 / 验收通过」；reject 固定「退回实施」。
 * 未知动作原样返回，避免系统事件 content 里出现 undefined。
 */
export function workflowActionLabel(action: string, stage?: string | null): string {
  if (action === 'confirm') {
    if (stage === 'acceptance') return '验收通过'
    if (stage === 'discussing') return '批准实施'
  }
  if (action === 'reject') return '退回实施'
  return WORKFLOW_ACTION_LABELS[action as WorkflowAction] ?? action
}

/** 未知阶段原样返回，避免系统事件 content 里出现 undefined。 */
export function workflowStageLabel(stage: string): string {
  return WORKFLOW_STAGE_LABELS[stage as AnyWorkflowStage] ?? stage
}

/** 新写入仅允许 4 阶段；legacy reviewing 只读。 */
export function isWorkflowStage(value: string): value is WorkflowStage {
  return (WORKFLOW_STAGES as readonly string[]).includes(value)
}

/** 读取（历史回放）允许 4 阶段 + legacy reviewing。 */
export function isAnyWorkflowStage(value: string): value is AnyWorkflowStage {
  return isWorkflowStage(value) || (LEGACY_WORKFLOW_STAGES as readonly string[]).includes(value)
}

/**
 * 读投影：旧的 `workflow_action` 置空——按无 action / 无目标的汇报卡处理。
 * 只针对被替换的旧值，以及旧的 owner `accept`（workflow_action、无指针）；新 `accept` 是 reaction。
 */
export function readWorkflowAction(type: string, action: string | null | undefined): string | null {
  if (action === null || action === undefined) return null
  if (OBSOLETE_WORKFLOW_ACTIONS.has(action)) return null
  if (type === 'workflow_action' && action === 'accept') return null
  return action
}

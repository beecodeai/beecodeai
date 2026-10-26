/** 新阶段（4 值）；`reviewing` 只作历史只读展示，不进写路径。 */
export const WORKFLOW_STAGES = ['discussing', 'developing', 'acceptance', 'done'] as const

export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

/** 旧模型遗留阶段：closed 遗留任务只读展示。 */
export const LEGACY_WORKFLOW_STAGES = ['reviewing'] as const
export type LegacyWorkflowStage = (typeof LEGACY_WORKFLOW_STAGES)[number]
export type AnyWorkflowStage = WorkflowStage | LegacyWorkflowStage

/** 读取（历史回放）接受的阶段值；写路径只用 WORKFLOW_STAGES。 */
export const WORKFLOW_STAGE_VALUES = [...WORKFLOW_STAGES, ...LEGACY_WORKFLOW_STAGES] as const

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

export function isWorkflowStage(value: string): value is AnyWorkflowStage {
  return (WORKFLOW_STAGE_VALUES as readonly string[]).includes(value)
}

export function getEffectiveWorkflowStage(task: {
  workflowStage: string | null
  isRecurring: boolean
}): AnyWorkflowStage {
  if (task.workflowStage === null) {
    return task.isRecurring ? 'developing' : 'discussing'
  }
  if (!isWorkflowStage(task.workflowStage)) {
    throw new Error(`未知 Workflow 阶段: ${task.workflowStage}`)
  }
  return task.workflowStage
}

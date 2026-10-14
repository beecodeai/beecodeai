export const WORKFLOW_STAGES = [
  'discussing',
  'developing',
  'reviewing',
  'acceptance',
  'done',
] as const

export type WorkflowStage = (typeof WORKFLOW_STAGES)[number]

export const WORKFLOW_ACTIONS = [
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

export function isWorkflowStage(value: string): value is WorkflowStage {
  return (WORKFLOW_STAGES as readonly string[]).includes(value)
}

export function getEffectiveWorkflowStage(task: {
  workflowStage: string | null
  isRecurring: boolean
}): WorkflowStage {
  if (task.workflowStage === null) {
    return task.isRecurring ? 'developing' : 'discussing'
  }
  if (!isWorkflowStage(task.workflowStage)) {
    throw new Error(`未知 Workflow 阶段: ${task.workflowStage}`)
  }
  return task.workflowStage
}

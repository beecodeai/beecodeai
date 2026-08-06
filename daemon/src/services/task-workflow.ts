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
  'enter-privileged',
  'exit-privileged',
] as const

export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number]

export function isWorkflowAction(value: string): value is WorkflowAction {
  return (WORKFLOW_ACTIONS as readonly string[]).includes(value)
}

export type TaskWorkflowErrorCode =
  | 'WorkflowInvalidTransition'
  | 'WorkflowPermissionDenied'
  | 'WorkflowRoleMissing'

export class TaskWorkflowError extends Error {
  constructor(
    public readonly code: TaskWorkflowErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'TaskWorkflowError'
  }
}

type WorkflowActor = 'executor' | 'reviewer' | 'human'

type WorkflowRule = {
  from: readonly WorkflowStage[]
  to: WorkflowStage
  actor: WorkflowActor
}

const WORKFLOW_RULES: Record<
  Exclude<WorkflowAction, 'enter-privileged' | 'exit-privileged'>,
  WorkflowRule
> = {
  propose: { from: ['discussing'], to: 'proposed', actor: 'reviewer' },
  'request-revision': { from: ['proposed'], to: 'discussing', actor: 'human' },
  'approve-proposal': { from: ['proposed'], to: 'developing', actor: 'human' },
  'request-review': { from: ['developing'], to: 'reviewing', actor: 'executor' },
  'request-changes': { from: ['reviewing'], to: 'developing', actor: 'reviewer' },
  'approve-for-acceptance': { from: ['reviewing'], to: 'acceptance', actor: 'reviewer' },
  reject: { from: ['acceptance'], to: 'developing', actor: 'human' },
  accept: { from: ['acceptance'], to: 'done', actor: 'human' },
  rediscuss: {
    from: ['developing', 'reviewing', 'acceptance', 'done'],
    to: 'discussing',
    actor: 'human',
  },
}

export function isWorkflowStage(value: string): value is WorkflowStage {
  return (WORKFLOW_STAGES as readonly string[]).includes(value)
}

export function getEffectiveWorkflowStage(task: {
  workflow_stage: string | null
  is_recurring: boolean
}): WorkflowStage {
  if (task.workflow_stage === null) {
    return task.is_recurring ? 'developing' : 'discussing'
  }
  if (!isWorkflowStage(task.workflow_stage)) {
    throw new Error(`未知 Workflow 阶段: ${task.workflow_stage}`)
  }
  return task.workflow_stage
}

export function encodeWorkflowStage(
  stage: WorkflowStage,
  isRecurring: boolean,
): WorkflowStage | null {
  if (stage === 'discussing' && !isRecurring) return null
  return stage
}

export function planWorkflowAction(input: {
  action: WorkflowAction
  current_stage: WorkflowStage
  author: { author_type: 'human' | 'agent'; author_id: string | null }
  executor_agent_id: string | null
  reviewer_agent_id: string | null
  privileged_mode?: boolean
  task_status?: string
  active_agent_ids?: string[]
}): { old_stage: WorkflowStage; new_stage: WorkflowStage } {
  if (input.action === 'enter-privileged' || input.action === 'exit-privileged') {
    if (input.author.author_type !== 'human') {
      throw new TaskWorkflowError(
        'WorkflowPermissionDenied',
        `无权执行 Workflow 动作: ${input.action}`,
      )
    }
    const entering = input.action === 'enter-privileged'
    if (
      input.task_status !== 'open' ||
      (entering && input.current_stage === 'done') ||
      input.privileged_mode === entering
    ) {
      throw new TaskWorkflowError(
        'WorkflowInvalidTransition',
        `当前任务状态不能执行 ${input.action}`,
      )
    }
    return { old_stage: input.current_stage, new_stage: input.current_stage }
  }

  const rule = WORKFLOW_RULES[input.action]
  if (!rule.from.includes(input.current_stage)) {
    throw new TaskWorkflowError(
      'WorkflowInvalidTransition',
      `当前 Workflow 阶段不能执行 ${input.action}: ${input.current_stage}`,
    )
  }

  if (rule.actor !== 'human') {
    const requiredAgentId =
      rule.actor === 'executor' ? input.executor_agent_id : input.reviewer_agent_id
    if (requiredAgentId === null) {
      throw new TaskWorkflowError(
        'WorkflowRoleMissing',
        `任务尚未设置 ${rule.actor === 'executor' ? 'executor' : 'reviewer'}`,
      )
    }
  }

  const privilegedExecutor =
    input.author.author_type === 'agent' &&
    input.task_status === 'open' &&
    input.privileged_mode === true &&
    input.author.author_id !== null &&
    input.author.author_id === input.executor_agent_id &&
    (input.active_agent_ids ?? []).includes(input.author.author_id)
  const allowed =
    privilegedExecutor ||
    (rule.actor === 'human'
      ? input.author.author_type === 'human'
      : input.author.author_type === 'agent' &&
        input.author.author_id ===
          (rule.actor === 'executor' ? input.executor_agent_id : input.reviewer_agent_id))
  if (!allowed) {
    throw new TaskWorkflowError(
      'WorkflowPermissionDenied',
      `无权执行 Workflow 动作: ${input.action}`,
    )
  }

  return { old_stage: input.current_stage, new_stage: rule.to }
}

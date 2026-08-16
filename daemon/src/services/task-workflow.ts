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
  actors: readonly WorkflowActor[]
  reviewerFrom?: readonly WorkflowStage[]
}

const WORKFLOW_RULES: Record<
  Exclude<WorkflowAction, 'enter-privileged' | 'exit-privileged'>,
  WorkflowRule
> = {
  propose: { from: ['discussing', 'proposed'], to: 'proposed', actors: ['reviewer'] },
  'approve-proposal': { from: ['proposed'], to: 'developing', actors: ['human'] },
  'request-review': { from: ['developing'], to: 'reviewing', actors: ['executor'] },
  'request-changes': { from: ['reviewing'], to: 'developing', actors: ['reviewer'] },
  'approve-for-acceptance': {
    from: ['reviewing', 'acceptance'],
    to: 'acceptance',
    actors: ['reviewer'],
  },
  reject: { from: ['acceptance'], to: 'developing', actors: ['human', 'reviewer'] },
  accept: { from: ['acceptance'], to: 'done', actors: ['human'] },
  rediscuss: {
    from: ['proposed', 'developing', 'reviewing', 'acceptance', 'done'],
    to: 'discussing',
    actors: ['human', 'reviewer'],
    reviewerFrom: ['proposed', 'developing', 'reviewing', 'acceptance'],
  },
  end: {
    from: ['discussing', 'proposed', 'developing', 'reviewing', 'acceptance'],
    to: 'done',
    actors: ['human'],
  },
}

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
  author: { authorType: 'human' | 'agent'; authorId: number | null }
  executorAgentId: number | null
  reviewerAgentId: number | null
  privilegedMode?: boolean
  task_status?: string
  active_agentIds?: number[]
}): { oldStage: WorkflowStage; newStage: WorkflowStage } {
  if (input.action === 'enter-privileged' || input.action === 'exit-privileged') {
    if (input.author.authorType !== 'human') {
      throw new TaskWorkflowError(
        'WorkflowPermissionDenied',
        `无权执行 Workflow 动作: ${input.action}`,
      )
    }
    const entering = input.action === 'enter-privileged'
    if (
      input.task_status !== 'open' ||
      (entering && input.current_stage === 'done') ||
      input.privilegedMode === entering
    ) {
      throw new TaskWorkflowError(
        'WorkflowInvalidTransition',
        `当前任务状态不能执行 ${input.action}`,
      )
    }
    return { oldStage: input.current_stage, newStage: input.current_stage }
  }

  const rule = WORKFLOW_RULES[input.action]
  if (!rule.from.includes(input.current_stage)) {
    const message =
      input.action === 'request-changes' && input.current_stage === 'acceptance'
        ? '当前 Workflow 阶段不能执行 request-changes: acceptance；Reviewer 发现 blocking 时应执行 reject'
        : `当前 Workflow 阶段不能执行 ${input.action}: ${input.current_stage}`
    throw new TaskWorkflowError('WorkflowInvalidTransition', message)
  }

  const agentActor =
    input.author.authorType === 'agent'
      ? input.author.authorId === input.executorAgentId && rule.actors.includes('executor')
        ? 'executor'
        : input.author.authorId === input.reviewerAgentId && rule.actors.includes('reviewer')
          ? 'reviewer'
          : null
      : null
  if (
    input.author.authorType === 'agent' &&
    agentActor === null &&
    rule.actors.length === 1 &&
    rule.actors[0] !== 'human'
  ) {
    const requiredActor = rule.actors[0]
    const requiredAgentId =
      requiredActor === 'executor' ? input.executorAgentId : input.reviewerAgentId
    if (requiredAgentId === null) {
      throw new TaskWorkflowError('WorkflowRoleMissing', `任务尚未设置 ${requiredActor}`)
    }
  }

  const privilegedExecutor =
    input.author.authorType === 'agent' &&
    input.task_status === 'open' &&
    input.privilegedMode === true &&
    input.author.authorId !== null &&
    input.author.authorId === input.executorAgentId &&
    (input.active_agentIds ?? []).includes(input.author.authorId)
  const allowed =
    privilegedExecutor ||
    (input.author.authorType === 'human'
      ? rule.actors.includes('human')
      : agentActor !== null &&
        (agentActor !== 'reviewer' ||
          rule.reviewerFrom === undefined ||
          rule.reviewerFrom.includes(input.current_stage)))
  if (!allowed) {
    throw new TaskWorkflowError(
      'WorkflowPermissionDenied',
      `无权执行 Workflow 动作: ${input.action}`,
    )
  }

  return { oldStage: input.current_stage, newStage: rule.to }
}

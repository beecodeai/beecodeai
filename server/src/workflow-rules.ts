import type { WorkflowAction, WorkflowStage } from './workflow-labels.js'

export interface TransitionInput {
  action: WorkflowAction
  /** 当前阶段，可能是历史只读的 reviewing。 */
  stage: string
  /** 被审评论的 workflowAction（accept / reject 用）；无目标时为 null。 */
  targetAction?: string | null
  /** 任务级动作（owner / 父任务，eventType=workflow_action）；reviewer 的 comment 形态为 false。 */
  taskLevel?: boolean
}

/**
 * 单一阶段转移：效果只由（动作 + 阶段 [+ 被审卡类型]）决定，不因调用方而变。
 * 返回 null 表示阶段不变。
 */
export function transition({
  action,
  stage,
  targetAction,
  taskLevel = false,
}: TransitionInput): WorkflowStage | null {
  switch (action) {
    case 'proposal':
    case 'acceptance':
      // 发卡本身不改阶段。
      return null
    case 'accept':
      // 提案卡被审通过：实施 / 验收 → 讨论（等负责人批准）；讨论阶段不变。
      if (targetAction === 'proposal' && (stage === 'developing' || stage === 'acceptance'))
        return 'discussing'
      // 验收卡在实施阶段被审通过 → 验收；验收阶段重发再 accept 仍停在验收。
      if (targetAction === 'acceptance' && stage === 'developing') return 'acceptance'
      return null
    case 'reject':
      // 只有验收阶段可能退回实施；owner/父任务（taskLevel）或验收卡被退回才动阶段。
      if (stage !== 'acceptance') return null
      return taskLevel || targetAction === 'acceptance' ? 'developing' : null
    case 'confirm':
      if (stage === 'discussing') return 'developing'
      if (stage === 'acceptance') return 'done'
      return null
    case 'rediscuss':
      return 'discussing'
    case 'end':
      return 'done'
    case 'enter-privileged':
    case 'exit-privileged':
      return null
  }
}

/**
 * 动作 × 阶段：只描述按钮矩阵里的阶段门槛，不编码角色。
 * reviewer 的 accept / 带目标 reject 由 applyWorkflow 按被审卡类型校验阶段（本矩阵不感知卡类型）。
 */
export function isStageAllowed(action: WorkflowAction, stage: string): boolean {
  switch (action) {
    case 'proposal':
      // 验收阶段也可以发新提案（accept 后回讨论）。
      return stage === 'discussing' || stage === 'developing' || stage === 'acceptance'
    case 'acceptance':
      // 验收阶段允许重发验收卡。
      return stage === 'developing' || stage === 'acceptance'
    case 'accept':
      return true
    case 'reject':
      // 任务级退回只在验收阶段；reviewer 退回不受此门槛限制。
      return stage === 'acceptance'
    case 'confirm':
      // 实施阶段没有 confirm；讨论 → 实施，验收 → 完成。
      return stage === 'discussing' || stage === 'acceptance'
    case 'rediscuss':
      return stage === 'developing' || stage === 'acceptance' || stage === 'done'
    case 'end':
      return stage === 'discussing' || stage === 'developing'
    case 'enter-privileged':
      return stage !== 'done'
    case 'exit-privileged':
      return true
  }
}

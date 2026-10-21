import type { WorkflowAction, WorkflowStage } from './workflow-labels.js'

export interface TransitionInput {
  action: WorkflowAction
  /** 当前阶段，可能是历史只读的 reviewing。 */
  stage: string
  /** 被审评论的 workflowAction（accept / reject 用）；无目标时为 null。 */
  targetAction?: string | null
}

/**
 * 单一阶段转移：效果只由（动作 + 阶段 [+ 被审评论的类型]）决定，不因调用方而变。
 * 返回 null 表示阶段不变。
 */
export function transition({ action, stage, targetAction }: TransitionInput): WorkflowStage | null {
  switch (action) {
    case 'proposal':
    case 'acceptance':
      return null
    case 'accept':
      // 验收卡在 developing 被 accept = 进入 acceptance；其余 accept 不改阶段。
      return targetAction === 'acceptance' && stage === 'developing' ? 'acceptance' : null
    case 'reject':
      return stage === 'acceptance' ? 'developing' : null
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

/** 任务级动作的允许阶段；accept / reviewer reject 还需要有被审评论，在 applyWorkflow 里校验。 */
export function isStageAllowed(action: WorkflowAction, stage: string): boolean {
  switch (action) {
    case 'proposal':
      return stage === 'discussing' || stage === 'developing'
    case 'acceptance':
      return stage === 'developing'
    case 'accept':
    case 'reject':
      return true
    case 'confirm':
      return stage === 'discussing' || stage === 'developing' || stage === 'acceptance'
    case 'rediscuss':
      return true
    case 'end':
      return stage === 'discussing' || stage === 'developing' || stage === 'acceptance'
    case 'enter-privileged':
      return stage !== 'done'
    case 'exit-privileged':
      return true
  }
}

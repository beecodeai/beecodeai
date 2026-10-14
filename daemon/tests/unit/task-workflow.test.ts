import { describe, expect, it } from 'vitest'

import {
  getEffectiveWorkflowStage,
  isWorkflowStage,
  WORKFLOW_ACTIONS,
  WORKFLOW_STAGES,
} from '../../src/services/task-workflow'

describe('task workflow 常量与阶段推导', () => {
  it('锁定五阶段与 10 个动作（业务规则校验归属 Server，daemon 只保留常量）', () => {
    expect(WORKFLOW_STAGES).toEqual(['discussing', 'developing', 'reviewing', 'acceptance', 'done'])
    expect(WORKFLOW_ACTIONS).toEqual([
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
    ])
    expect(isWorkflowStage('proposed')).toBe(false)
    expect(isWorkflowStage('reviewing')).toBe(true)
  })

  it('默认普通任务 discussing、重复任务 developing', () => {
    expect(getEffectiveWorkflowStage({ workflowStage: null, isRecurring: false })).toBe(
      'discussing',
    )
    expect(getEffectiveWorkflowStage({ workflowStage: null, isRecurring: true })).toBe('developing')
    expect(getEffectiveWorkflowStage({ workflowStage: 'reviewing', isRecurring: false })).toBe(
      'reviewing',
    )
  })

  it('未知持久化阶段显式报错，不猜', () => {
    expect(() =>
      getEffectiveWorkflowStage({ workflowStage: 'mystery', isRecurring: false }),
    ).toThrow('未知 Workflow 阶段')
  })
})

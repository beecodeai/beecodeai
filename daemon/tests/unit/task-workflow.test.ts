import { describe, expect, it } from 'vitest'

import {
  getEffectiveWorkflowStage,
  isWorkflowStage,
  WORKFLOW_ACTIONS,
  WORKFLOW_STAGES,
} from '../../src/services/task-workflow'

describe('task workflow 常量与阶段推导', () => {
  it('锁定四阶段与 9 个动作，reviewing 只作 legacy 只读（业务规则校验归属 Server）', () => {
    expect(WORKFLOW_STAGES).toEqual(['discussing', 'developing', 'acceptance', 'done'])
    expect(WORKFLOW_ACTIONS).toEqual([
      'proposal',
      'acceptance',
      'accept',
      'confirm',
      'reject',
      'rediscuss',
      'end',
      'enter-privileged',
      'exit-privileged',
    ])
    expect(isWorkflowStage('proposed')).toBe(false)
    // legacy reviewing 仍是可读阶段（历史回放），但不在 WORKFLOW_STAGES 里。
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

import { describe, expect, it } from 'vitest'
import {
  getBossWorkflowActions,
  isHumanWorkflowContentOptional,
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_ACTIONS,
  WORKFLOW_STAGE_LABELS,
  workflowActionLabel,
} from '@/lib/task-workflow.js'

describe('task workflow UI rules', () => {
  it('uses short Chinese stage labels（reviewing 只读）', () => {
    expect(Object.values(WORKFLOW_STAGE_LABELS)).toEqual([
      '讨论',
      '实施',
      '验收',
      '完成',
      '审查（旧）',
    ])
  })

  it('uses one consistent action for returning to discussion', () => {
    expect(WORKFLOW_ACTIONS).not.toContain('propose')
    expect(WORKFLOW_ACTIONS).not.toContain('request-revision')
    expect(WORKFLOW_ACTION_LABELS.rediscuss).toBe('回到讨论')
  })

  it('only exposes Boss actions for the current stage（v14 按钮矩阵）', () => {
    // 讨论/实施不再有 reject；实施无 confirm；验收无 end。
    expect(getBossWorkflowActions('discussing')).toEqual(['confirm', 'end'])
    expect(getBossWorkflowActions('developing')).toEqual(['rediscuss', 'end'])
    // 只读 legacy reviewing 不参与 owner 动作投影。
    expect(getBossWorkflowActions('reviewing')).toEqual([])
    expect(getBossWorkflowActions('acceptance')).toEqual(['confirm', 'reject', 'rediscuss'])
    expect(getBossWorkflowActions('done')).toEqual(['rediscuss'])
  })

  it('uses stage-aware action labels', () => {
    expect(workflowActionLabel('confirm', 'discussing')).toBe('批准实施')
    expect(workflowActionLabel('confirm', 'acceptance')).toBe('验收通过')
    expect(workflowActionLabel('reject', 'acceptance')).toBe('退回实施')
    expect(WORKFLOW_ACTION_LABELS.reject).toBe('退回实施')
  })

  it('lets every Human workflow action except accept omit comment content', () => {
    for (const action of WORKFLOW_ACTIONS) {
      expect(isHumanWorkflowContentOptional(action)).toBe(action !== 'accept')
    }
  })

  it('appends the privilege action without changing workflow stage', () => {
    expect(getBossWorkflowActions('discussing', false, true)).toEqual([
      'confirm',
      'end',
      'enter-privileged',
    ])
    // 非任务负责人不显示开启特权。
    expect(getBossWorkflowActions('discussing', false, false)).toEqual(['confirm', 'end'])
    expect(getBossWorkflowActions('discussing', true)).toEqual([
      'confirm',
      'end',
      'exit-privileged',
    ])
    expect(getBossWorkflowActions('done', false)).toEqual(['rediscuss'])
    // 完成阶段自动关闭；若仍开启也显示关闭特权。
    expect(getBossWorkflowActions('done', true)).toEqual(['rediscuss', 'exit-privileged'])
  })
})

import { describe, expect, it } from 'vitest'
import {
  getBossWorkflowActions,
  getWorkflowActionTarget,
  isHumanWorkflowContentOptional,
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_ACTIONS,
  WORKFLOW_STAGE_LABELS,
} from '@/lib/task-workflow.js'

describe('task workflow UI rules', () => {
  it('uses short Chinese stage labels', () => {
    expect(Object.values(WORKFLOW_STAGE_LABELS)).toEqual(['讨论', '实施', '审查', '验收', '完成'])
  })

  it('uses one consistent action for returning to discussion', () => {
    expect(WORKFLOW_ACTIONS).not.toContain('propose')
    expect(WORKFLOW_ACTIONS).not.toContain('request-revision')
    expect(WORKFLOW_ACTION_LABELS.rediscuss).toBe('回到讨论')
  })

  it('only exposes Boss actions for the current stage', () => {
    expect(getBossWorkflowActions('discussing')).toEqual(['approve-proposal', 'end'])
    expect(getBossWorkflowActions('developing')).toEqual(['rediscuss', 'end'])
    expect(getBossWorkflowActions('reviewing')).toEqual(['rediscuss', 'end'])
    expect(getBossWorkflowActions('acceptance')).toEqual(['reject', 'accept', 'rediscuss', 'end'])
    expect(getBossWorkflowActions('done')).toEqual(['rediscuss'])
  })

  it('lets every Human workflow action omit comment content', () => {
    for (const action of WORKFLOW_ACTIONS) {
      expect(isHumanWorkflowContentOptional(action)).toBe(true)
    }
  })

  it('appends the privilege action without changing workflow stage', () => {
    expect(getBossWorkflowActions('discussing', false, true)).toEqual([
      'approve-proposal',
      'end',
      'enter-privileged',
    ])
    // 非任务负责人不显示开启特权。
    expect(getBossWorkflowActions('discussing', false, false)).toEqual(['approve-proposal', 'end'])
    expect(getBossWorkflowActions('discussing', true)).toEqual([
      'approve-proposal',
      'end',
      'exit-privileged',
    ])
    expect(getBossWorkflowActions('done', false)).toEqual(['rediscuss'])
    expect(getWorkflowActionTarget('approve-proposal', 'discussing')).toBe('developing')
    expect(getWorkflowActionTarget('enter-privileged', 'reviewing')).toBe('reviewing')
    expect(getWorkflowActionTarget('end', 'reviewing')).toBe('done')
  })
})

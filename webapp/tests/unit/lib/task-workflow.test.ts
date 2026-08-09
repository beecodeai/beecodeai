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
    expect(Object.values(WORKFLOW_STAGE_LABELS)).toEqual([
      '讨论',
      '提案',
      '实施',
      '审查',
      '验收',
      '完成',
    ])
  })

  it('uses one consistent action for returning to discussion', () => {
    expect(WORKFLOW_ACTIONS).not.toContain('request-revision')
    expect(WORKFLOW_ACTION_LABELS.rediscuss).toBe('回到讨论')
  })

  it('only exposes Boss actions for the current stage', () => {
    expect(getBossWorkflowActions('discussing')).toEqual(['end'])
    expect(getBossWorkflowActions('proposed')).toEqual(['rediscuss', 'approve-proposal', 'end'])
    expect(getBossWorkflowActions('developing')).toEqual(['rediscuss', 'end'])
    expect(getBossWorkflowActions('reviewing')).toEqual(['rediscuss', 'end'])
    expect(getBossWorkflowActions('acceptance')).toEqual(['reject', 'accept', 'rediscuss', 'end'])
    expect(getBossWorkflowActions('done')).toEqual(['rediscuss'])
  })

  it('only lets Boss confirmation and privilege actions omit comment content', () => {
    expect(isHumanWorkflowContentOptional('approve-proposal')).toBe(true)
    expect(isHumanWorkflowContentOptional('accept')).toBe(true)
    expect(isHumanWorkflowContentOptional('end')).toBe(true)
    expect(isHumanWorkflowContentOptional('enter-privileged')).toBe(true)
    expect(isHumanWorkflowContentOptional('reject')).toBe(false)
  })

  it('appends the privilege action without changing workflow stage', () => {
    expect(getBossWorkflowActions('proposed', false)).toEqual([
      'rediscuss',
      'approve-proposal',
      'end',
      'enter-privileged',
    ])
    expect(getBossWorkflowActions('proposed', true)).toEqual([
      'rediscuss',
      'approve-proposal',
      'end',
      'exit-privileged',
    ])
    expect(getBossWorkflowActions('done', false)).toEqual(['rediscuss'])
    expect(getWorkflowActionTarget('enter-privileged', 'reviewing')).toBe('reviewing')
    expect(getWorkflowActionTarget('end', 'reviewing')).toBe('done')
  })
})

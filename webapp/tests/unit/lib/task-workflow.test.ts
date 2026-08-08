import { describe, expect, it } from 'vitest'
import {
  getBossWorkflowActions,
  getWorkflowActionTarget,
  isHumanWorkflowContentOptional,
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

  it('only exposes Boss actions for the current stage', () => {
    expect(getBossWorkflowActions('discussing')).toEqual([])
    expect(getBossWorkflowActions('proposed')).toEqual(['request-revision', 'approve-proposal'])
    expect(getBossWorkflowActions('acceptance')).toEqual(['reject', 'accept', 'rediscuss'])
    expect(getBossWorkflowActions('done')).toEqual(['rediscuss'])
  })

  it('only lets Boss confirmation and privilege actions omit comment content', () => {
    expect(isHumanWorkflowContentOptional('approve-proposal')).toBe(true)
    expect(isHumanWorkflowContentOptional('accept')).toBe(true)
    expect(isHumanWorkflowContentOptional('enter-privileged')).toBe(true)
    expect(isHumanWorkflowContentOptional('request-revision')).toBe(false)
    expect(isHumanWorkflowContentOptional('reject')).toBe(false)
  })

  it('appends the privilege action without changing workflow stage', () => {
    expect(getBossWorkflowActions('proposed', false)).toEqual([
      'request-revision',
      'approve-proposal',
      'enter-privileged',
    ])
    expect(getBossWorkflowActions('proposed', true)).toEqual([
      'request-revision',
      'approve-proposal',
      'exit-privileged',
    ])
    expect(getBossWorkflowActions('done', false)).toEqual(['rediscuss'])
    expect(getWorkflowActionTarget('enter-privileged', 'reviewing')).toBe('reviewing')
  })
})

import { describe, expect, it } from 'vitest'
import { getBossWorkflowActions, WORKFLOW_STAGE_LABELS } from '@/lib/task-workflow.js'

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
})

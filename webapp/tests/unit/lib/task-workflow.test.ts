import { describe, expect, it } from 'vitest'
import {
  getBossWorkflowActions,
  isHumanWorkflowContentOptional,
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_ACTIONS,
  WORKFLOW_STAGE_LABELS,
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

  it('only exposes Boss actions for the current stage', () => {
    // owner reject 任意阶段可用（§2.3）：developing 的决策提案也必须能退回。
    expect(getBossWorkflowActions('discussing')).toEqual(['confirm', 'reject', 'end'])
    expect(getBossWorkflowActions('developing')).toEqual(['confirm', 'reject', 'rediscuss', 'end'])
    // 只读 legacy reviewing 不参与 owner 动作投影。
    expect(getBossWorkflowActions('reviewing')).toEqual([])
    expect(getBossWorkflowActions('acceptance')).toEqual(['confirm', 'reject', 'rediscuss', 'end'])
    expect(getBossWorkflowActions('done')).toEqual(['rediscuss'])
  })

  it('lets every Human workflow action except accept omit comment content', () => {
    for (const action of WORKFLOW_ACTIONS) {
      expect(isHumanWorkflowContentOptional(action)).toBe(action !== 'accept')
    }
  })

  it('appends the privilege action without changing workflow stage', () => {
    expect(getBossWorkflowActions('discussing', false, true)).toEqual([
      'confirm',
      'reject',
      'end',
      'enter-privileged',
    ])
    // 非任务负责人不显示开启特权。
    expect(getBossWorkflowActions('discussing', false, false)).toEqual(['confirm', 'reject', 'end'])
    expect(getBossWorkflowActions('discussing', true)).toEqual([
      'confirm',
      'reject',
      'end',
      'exit-privileged',
    ])
    expect(getBossWorkflowActions('done', false)).toEqual(['rediscuss'])
  })
})

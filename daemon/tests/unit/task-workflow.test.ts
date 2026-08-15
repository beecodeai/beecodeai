import { describe, expect, it } from 'vitest'

import {
  encodeWorkflowStage,
  getEffectiveWorkflowStage,
  isHumanWorkflowContentOptional,
  planWorkflowAction,
  WORKFLOW_ACTIONS,
  type WorkflowAction,
} from '../../src/services/task-workflow'

describe('task workflow', () => {
  it('removes the superseded request-revision action', () => {
    expect(WORKFLOW_ACTIONS).not.toContain('request-revision')
  })

  it('defaults ordinary tasks to discussing and recurring tasks to developing', () => {
    expect(getEffectiveWorkflowStage({ workflowStage: null, isRecurring: false })).toBe(
      'discussing',
    )
    expect(getEffectiveWorkflowStage({ workflowStage: null, isRecurring: true })).toBe('developing')
  })

  it('rejects an unknown persisted workflow stage instead of guessing', () => {
    expect(() =>
      getEffectiveWorkflowStage({ workflowStage: 'mystery', isRecurring: false }),
    ).toThrow('未知 Workflow 阶段')
  })

  it.each([
    ['approve-proposal', true],
    ['accept', true],
    ['enter-privileged', true],
    ['exit-privileged', true],
    ['end', true],
    ['propose', false],
    ['request-review', false],
    ['request-changes', false],
    ['approve-for-acceptance', false],
    ['reject', false],
    ['rediscuss', false],
  ] as const)('classifies whether Boss may omit content for %s', (action, expected) => {
    expect(isHumanWorkflowContentOptional(action)).toBe(expected)
  })

  it.each(['discussing', 'proposed', 'developing', 'reviewing', 'acceptance'] as const)(
    'allows Boss to end a task from %s',
    (currentStage) => {
      expect(
        planWorkflowAction({
          action: 'end',
          current_stage: currentStage,
          author: { authorType: 'human', authorId: null },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
        }),
      ).toEqual({ oldStage: currentStage, newStage: 'done' })
    },
  )

  it('allows the active privileged executor to end a task', () => {
    expect(
      planWorkflowAction({
        action: 'end',
        current_stage: 'reviewing',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
        privilegedMode: true,
        task_status: 'open',
        active_agentIds: ['exec', 'review'],
      }),
    ).toEqual({ oldStage: 'reviewing', newStage: 'done' })
  })

  it.each(['exec', 'review'] as const)('rejects end from ordinary Agent %s', (authorId) => {
    expect(() =>
      planWorkflowAction({
        action: 'end',
        current_stage: 'discussing',
        author: { authorType: 'agent', authorId: authorId },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('无权执行 Workflow 动作')
  })

  it('rejects end from done', () => {
    expect(() =>
      planWorkflowAction({
        action: 'end',
        current_stage: 'done',
        author: { authorType: 'human', authorId: null },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('当前 Workflow 阶段不能执行')
  })

  it('encodes discussing as the task-type default without breaking recurring rediscuss', () => {
    expect(encodeWorkflowStage('discussing', false)).toBeNull()
    expect(encodeWorkflowStage('discussing', true)).toBe('discussing')
    expect(encodeWorkflowStage('reviewing', true)).toBe('reviewing')
  })

  it.each([
    ['propose', 'discussing', 'proposed', 'reviewer'],
    ['propose', 'proposed', 'proposed', 'reviewer'],
    ['approve-proposal', 'proposed', 'developing', 'human'],
    ['request-review', 'developing', 'reviewing', 'executor'],
    ['request-changes', 'reviewing', 'developing', 'reviewer'],
    ['approve-for-acceptance', 'reviewing', 'acceptance', 'reviewer'],
    ['approve-for-acceptance', 'acceptance', 'acceptance', 'reviewer'],
    ['reject', 'acceptance', 'developing', 'human'],
    ['accept', 'acceptance', 'done', 'human'],
  ] as const)(
    '%s moves %s to %s for the required actor',
    (action, currentStage, expectedStage, actor) => {
      const author =
        actor === 'human'
          ? { authorType: 'human' as const, authorId: null }
          : {
              authorType: 'agent' as const,
              authorId: actor === 'executor' ? 'exec' : 'review',
            }

      expect(
        planWorkflowAction({
          action,
          current_stage: currentStage,
          author,
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
        }),
      ).toEqual({ oldStage: currentStage, newStage: expectedStage })
    },
  )

  it.each([
    ['rediscuss', 'proposed', 'discussing'],
    ['reject', 'acceptance', 'developing'],
    ['rediscuss', 'developing', 'discussing'],
    ['rediscuss', 'reviewing', 'discussing'],
    ['rediscuss', 'acceptance', 'discussing'],
  ] as const)(
    'allows the reviewer to perform rollback action %s from %s',
    (action, currentStage, expectedStage) => {
      expect(
        planWorkflowAction({
          action,
          current_stage: currentStage,
          author: { authorType: 'agent', authorId: 'review' },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
        }),
      ).toEqual({ oldStage: currentStage, newStage: expectedStage })
    },
  )

  it.each([
    ['rediscuss', 'proposed'],
    ['reject', 'acceptance'],
    ['rediscuss', 'reviewing'],
  ] as const)(
    'allows the privileged executor to perform rollback action %s',
    (action, currentStage) => {
      expect(() =>
        planWorkflowAction({
          action,
          current_stage: currentStage,
          author: { authorType: 'agent', authorId: 'exec' },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
          privilegedMode: true,
          task_status: 'open',
          active_agentIds: ['exec', 'review'],
        }),
      ).not.toThrow()
    },
  )

  it.each([
    ['rediscuss', 'proposed'],
    ['reject', 'acceptance'],
    ['rediscuss', 'reviewing'],
  ] as const)('rejects rollback action %s from the ordinary executor', (action, currentStage) => {
    expect(() =>
      planWorkflowAction({
        action,
        current_stage: currentStage,
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('无权执行 Workflow 动作')
  })

  it('lets the privileged executor rediscuss from done before applying reviewer limits', () => {
    expect(
      planWorkflowAction({
        action: 'rediscuss',
        current_stage: 'done',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
        privilegedMode: true,
        task_status: 'open',
        active_agentIds: ['exec', 'review'],
      }),
    ).toEqual({ oldStage: 'done', newStage: 'discussing' })
  })

  it('keeps rediscussing an accepted task as a Boss-only action', () => {
    expect(() =>
      planWorkflowAction({
        action: 'rediscuss',
        current_stage: 'done',
        author: { authorType: 'agent', authorId: 'review' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('无权执行 Workflow 动作')
  })

  it.each(['proposed', 'developing', 'reviewing', 'acceptance', 'done'] as const)(
    'allows Boss to rediscuss from %s',
    (currentStage) => {
      expect(
        planWorkflowAction({
          action: 'rediscuss',
          current_stage: currentStage,
          author: { authorType: 'human', authorId: null },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
        }),
      ).toEqual({ oldStage: currentStage, newStage: 'discussing' })
    },
  )

  it('does not couple workflow actions to task open or closed status', () => {
    expect(
      planWorkflowAction({
        action: 'request-review',
        current_stage: 'developing',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toEqual({ oldStage: 'developing', newStage: 'reviewing' })
  })

  it('allows one Agent holding both roles to resubmit acceptance', () => {
    expect(
      planWorkflowAction({
        action: 'approve-for-acceptance',
        current_stage: 'acceptance',
        author: { authorType: 'agent', authorId: 'solo' },
        executorAgentId: 'solo',
        reviewerAgentId: 'solo',
      }),
    ).toEqual({ oldStage: 'acceptance', newStage: 'acceptance' })
  })

  it('rejects acceptance resubmission from an executor who is not the reviewer', () => {
    expect(() =>
      planWorkflowAction({
        action: 'approve-for-acceptance',
        current_stage: 'acceptance',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('无权执行 Workflow 动作')
  })

  it('allows one Agent holding both roles to submit the proposal', () => {
    expect(
      planWorkflowAction({
        action: 'propose',
        current_stage: 'discussing',
        author: { authorType: 'agent', authorId: 'solo' },
        executorAgentId: 'solo',
        reviewerAgentId: 'solo',
      }),
    ).toEqual({ oldStage: 'discussing', newStage: 'proposed' })
  })

  it.each([
    ['propose', 'exec'],
    ['request-review', 'review'],
    ['accept', 'exec'],
  ] as Array<[WorkflowAction, string]>)(
    'rejects %s when the actor lacks the required role',
    (action, authorId) => {
      const stageByAction = {
        propose: 'discussing',
        'request-review': 'developing',
        accept: 'acceptance',
      } as const
      expect(() =>
        planWorkflowAction({
          action,
          current_stage: stageByAction[action],
          author: { authorType: 'agent', authorId: authorId },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
        }),
      ).toThrow('无权执行 Workflow 动作')
    },
  )

  it('points acceptance request-changes to the reviewer reject action', () => {
    expect(() =>
      planWorkflowAction({
        action: 'request-changes',
        current_stage: 'acceptance',
        author: { authorType: 'agent', authorId: 'review' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow(
      '当前 Workflow 阶段不能执行 request-changes: acceptance；Reviewer 发现 blocking 时应执行 reject',
    )
  })

  it('rejects an action from the wrong source stage', () => {
    expect(() =>
      planWorkflowAction({
        action: 'request-review',
        current_stage: 'reviewing',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
      }),
    ).toThrow('当前 Workflow 阶段不能执行')
  })

  it.each(['enter-privileged', 'exit-privileged'] as const)(
    'allows only Boss to perform %s without changing the workflow stage',
    (action) => {
      expect(
        planWorkflowAction({
          action,
          current_stage: 'developing',
          author: { authorType: 'human', authorId: null },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
          privilegedMode: action === 'exit-privileged',
          task_status: 'open',
        }),
      ).toEqual({ oldStage: 'developing', newStage: 'developing' })

      expect(() =>
        planWorkflowAction({
          action,
          current_stage: 'developing',
          author: { authorType: 'agent', authorId: 'exec' },
          executorAgentId: 'exec',
          reviewerAgentId: 'review',
          privilegedMode: action === 'exit-privileged',
          task_status: 'open',
        }),
      ).toThrow('无权执行 Workflow 动作')
    },
  )

  it('lets the active privileged executor perform a Boss workflow action', () => {
    expect(
      planWorkflowAction({
        action: 'approve-proposal',
        current_stage: 'proposed',
        author: { authorType: 'agent', authorId: 'exec' },
        executorAgentId: 'exec',
        reviewerAgentId: 'review',
        privilegedMode: true,
        task_status: 'open',
        active_agentIds: ['exec', 'review'],
      }),
    ).toEqual({ oldStage: 'proposed', newStage: 'developing' })
  })

  it.each([
    ['propose', 'discussing', null, 'exec'],
    ['request-review', 'developing', 'review', null],
  ] as const)(
    'reports a missing required role for %s',
    (action, currentStage, reviewerAgentId, executorAgentId) => {
      let thrown: unknown
      try {
        planWorkflowAction({
          action,
          current_stage: currentStage,
          author: { authorType: 'agent', authorId: 'agent' },
          executorAgentId: executorAgentId,
          reviewerAgentId: reviewerAgentId,
        })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject({ code: 'WorkflowRoleMissing' })
    },
  )
})

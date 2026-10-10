import { beforeEach, describe, expect, it } from 'vitest'
import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events'
import {
  applyPullRequestState,
  projectPullRequestLinks,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'

const selectedLink: PullRequestLink = {
  href: 'https://github.com/acme/app/pull/42?tab=checks',
  canonicalUrl: 'https://github.com/acme/app/pull/42',
  platform: 'github',
  host: 'github.com',
  repositoryPath: 'acme/app',
  number: 42,
}

describe('task store pull request projection', () => {
  beforeEach(() => {
    useTaskStore.setState({
      taskById: {},
      eventLogs: {},
      pullRequestStates: {},
      lastSyncedEventId: {},
    })
  })

  it('records live PR state separately without mutating immutable events', () => {
    const events: TaskEvent[] = [
      {
        id: 1,
        taskId: 'task-1',
        type: 'comment',
        authorId: 'agent',
        authorType: 'agent',
        createdAt: 1,
        content: 'first',
        pullRequestLinks: [selectedLink],
      },
      {
        id: 2,
        taskId: 'task-1',
        type: 'workflow_action',
        workflowAction: 'request-review',
        authorId: null,
        authorType: 'user',
        createdAt: 2,
        oldStage: 'developing',
        newStage: 'reviewing',
        content: 'second',
        pullRequestLinks: [
          { ...selectedLink, href: 'https://github.com/acme/app/pull/42#discussion' },
          { ...selectedLink, href: 'https://github.com/acme/app/pull/43', number: 43 },
        ],
      },
    ]
    useTaskStore.setState({ eventLogs: { 'task-1': events } })

    useTaskStore.getState().recordPullRequestState(selectedLink, 'merged', 1_700_000_000_000)

    expect(useTaskStore.getState().eventLogs['task-1']).toBe(events)
    expect(useTaskStore.getState().eventLogs['task-1']).toEqual(events)
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)],
    ).toEqual({
      state: 'merged',
      lastRefreshedAt: 1_700_000_000_000,
    })
  })

  it('derives every matching comment link from one independent PR projection', () => {
    const otherLink = {
      ...selectedLink,
      href: 'https://github.com/acme/app/pull/43',
      canonicalUrl: 'https://github.com/acme/app/pull/43',
      number: 43,
    }
    const states = {
      [pullRequestProjectionKey(selectedLink)]: {
        state: 'merged' as const,
        lastRefreshedAt: 1_700_000_000_000,
      },
    }

    expect(
      projectPullRequestLinks(
        [selectedLink, { ...selectedLink, href: 'https://github.com/acme/app/pull/42#discussion' }],
        states,
      ),
    ).toEqual([
      expect.objectContaining({
        state: 'merged',
        lastRefreshedAt: 1_700_000_000_000,
      }),
      expect.objectContaining({
        state: 'merged',
        lastRefreshedAt: 1_700_000_000_000,
      }),
    ])
    expect(projectPullRequestLinks([otherLink], states)?.[0]).not.toHaveProperty('state')
  })

  it('does not project an HTTP record onto a distinct HTTPS canonical URL', () => {
    const httpLink: PullRequestLink = {
      href: 'http://gitlab.example/group/app/-/merge_requests/42',
      canonicalUrl: 'http://gitlab.example/group/app/-/merge_requests/42',
      platform: 'gitlab',
      host: 'gitlab.example',
      repositoryPath: 'group/app',
      number: 42,
    }
    const httpsLink: PullRequestLink = {
      ...httpLink,
      href: 'https://gitlab.example/group/app/-/merge_requests/42',
      canonicalUrl: 'https://gitlab.example/group/app/-/merge_requests/42',
    }
    const states = {
      [pullRequestProjectionKey(httpLink)]: {
        state: 'closed' as const,
        lastRefreshedAt: 1_700_000_000_000,
      },
    }

    expect(projectPullRequestLinks([httpLink], states)?.[0]).toHaveProperty('state', 'closed')
    expect(projectPullRequestLinks([httpsLink], states)?.[0]).not.toHaveProperty('state')
  })

  it('extracts daemon-cached states when immutable event logs are loaded', () => {
    const events: TaskEvent[] = [
      {
        id: 1,
        taskId: 'task-1',
        type: 'comment',
        authorId: 'agent',
        authorType: 'agent',
        createdAt: 1,
        content: 'first',
        pullRequestLinks: [
          {
            ...selectedLink,
            state: 'closed',
            lastRefreshedAt: 1_600_000_000_000,
          },
        ],
      },
    ]

    useTaskStore.getState().setEventLogs('task-1', events)

    expect(useTaskStore.getState().eventLogs['task-1']).toBe(events)
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)],
    ).toEqual({
      state: 'closed',
      lastRefreshedAt: 1_600_000_000_000,
    })
  })

  it('lets a later daemon refresh replace an older live projection without client clock input', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    const events: TaskEvent[] = [
      {
        id: 2,
        taskId: 'task-1',
        type: 'comment',
        authorId: 'agent',
        authorType: 'agent',
        createdAt: 2,
        content: 'later daemon state',
        pullRequestLinks: [
          {
            ...selectedLink,
            state: 'merged',
            lastRefreshedAt: 2_000,
          },
        ],
      },
    ]

    useTaskStore.getState().setEventLogs('task-1', events)

    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)],
    ).toEqual({ state: 'merged', lastRefreshedAt: 2_000 })
  })

  it('clears mergeFailure only for terminal states and preserves merging', () => {
    const entry = {
      state: 'open' as const,
      lastRefreshedAt: 1,
      merging: true,
      mergeFailure: { message: 'x', uncertain: false },
    }
    expect(applyPullRequestState(entry, 'open', 2)).toMatchObject({
      merging: true,
      mergeFailure: { message: 'x', uncertain: false },
    })
    expect(applyPullRequestState(entry, 'merged', 3)).toEqual({
      state: 'merged',
      lastRefreshedAt: 3,
      merging: true,
    })
    expect(applyPullRequestState(entry, 'closed', 4)).toEqual({
      state: 'closed',
      lastRefreshedAt: 4,
      merging: true,
    })
  })

  it('scopes merging per canonical URL and clears the old failure when a new merge starts', () => {
    const other = {
      ...selectedLink,
      href: 'https://github.com/acme/app/pull/43',
      canonicalUrl: 'https://github.com/acme/app/pull/43',
      number: 43,
    }
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    useTaskStore.getState().recordPullRequestState(other, 'open', 1_000)
    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: '被平台拒绝', uncertain: false })
    useTaskStore.getState().beginPullRequestMerge(selectedLink)

    const states = useTaskStore.getState().pullRequestStates
    expect(states[pullRequestProjectionKey(selectedLink)]).toMatchObject({ merging: true })
    expect(states[pullRequestProjectionKey(selectedLink)]?.mergeFailure).toBeUndefined()
    expect(states[pullRequestProjectionKey(other)]?.merging).toBeUndefined()
  })

  it('keeps the failure reason after the merge ends', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    useTaskStore.getState().beginPullRequestMerge(selectedLink)
    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: '结果未知', uncertain: true })
    useTaskStore.getState().endPullRequestMerge(selectedLink)

    const entry = useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
    expect(entry?.merging).toBeUndefined()
    expect(entry?.mergeFailure).toEqual({ message: '结果未知', uncertain: true })
  })

  it('keeps a failure while the PR is open and clears it once merged or closed', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: '合并未完成', uncertain: false })

    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 2_000)
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
        ?.mergeFailure,
    ).toBeDefined()

    useTaskStore.getState().recordPullRequestState(selectedLink, 'merged', 3_000)
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
        ?.mergeFailure,
    ).toBeUndefined()

    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: 'x', uncertain: false })
    useTaskStore.getState().recordPullRequestState(selectedLink, 'closed', 4_000)
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
        ?.mergeFailure,
    ).toBeUndefined()
  })

  it('batch recordStates applies the same monotonic guard and terminal clearing', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: '旧错误', uncertain: false })

    useTaskStore
      .getState()
      .recordPullRequestStates([{ ...selectedLink, state: 'open', lastRefreshedAt: 500 }])
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
        ?.lastRefreshedAt,
    ).toBe(1_000)

    useTaskStore
      .getState()
      .recordPullRequestStates([{ ...selectedLink, state: 'merged', lastRefreshedAt: 2_000 }])
    const entry = useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)]
    expect(entry?.state).toBe('merged')
    expect(entry?.mergeFailure).toBeUndefined()
  })

  it('skips batch links without state or lastRefreshedAt', () => {
    useTaskStore.getState().recordPullRequestStates([{ ...selectedLink }])
    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)],
    ).toBeUndefined()
  })

  it('does not leak the failure reason into the projected link data', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    useTaskStore
      .getState()
      .recordPullRequestMergeFailure(selectedLink, { message: '失败', uncertain: false })
    useTaskStore.getState().beginPullRequestMerge(selectedLink)

    const [projected] =
      projectPullRequestLinks([selectedLink], useTaskStore.getState().pullRequestStates) ?? []
    expect(projected).toMatchObject({ merging: true, state: 'open' })
    expect(projected).not.toHaveProperty('mergeFailure')
  })
})

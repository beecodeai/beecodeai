import { beforeEach, describe, expect, it } from 'vitest'
import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events'
import {
  projectPullRequestLinks,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'

const selectedLink: PullRequestLink = {
  href: 'https://github.com/acme/app/pull/42?tab=checks',
  canonical_url: 'https://github.com/acme/app/pull/42',
  platform: 'github',
  host: 'github.com',
  repository_path: 'acme/app',
  number: 42,
}

describe('task store pull request projection', () => {
  beforeEach(() => {
    useTaskStore.setState({ tasks: {}, eventLogs: {}, pullRequestStates: {} })
  })

  it('records live PR state separately without mutating immutable events', () => {
    const events: TaskEvent[] = [
      {
        id: 1,
        task_id: 'task-1',
        type: 'comment',
        author_id: 'agent',
        author_type: 'agent',
        created_at: 1,
        content: 'first',
        pull_request_links: [selectedLink],
      },
      {
        id: 2,
        task_id: 'task-1',
        type: 'stage_changed',
        author_id: null,
        author_type: 'human',
        created_at: 2,
        old_stage: 'developing',
        new_stage: 'reviewing',
        content: 'second',
        pull_request_links: [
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
      last_refreshed_at: 1_700_000_000_000,
    })
  })

  it('derives every matching comment link from one independent PR projection', () => {
    const otherLink = {
      ...selectedLink,
      href: 'https://github.com/acme/app/pull/43',
      canonical_url: 'https://github.com/acme/app/pull/43',
      number: 43,
    }
    const states = {
      [pullRequestProjectionKey(selectedLink)]: {
        state: 'merged' as const,
        last_refreshed_at: 1_700_000_000_000,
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
        last_refreshed_at: 1_700_000_000_000,
      }),
      expect.objectContaining({
        state: 'merged',
        last_refreshed_at: 1_700_000_000_000,
      }),
    ])
    expect(projectPullRequestLinks([otherLink], states)?.[0]).not.toHaveProperty('state')
  })

  it('does not project an HTTP record onto a distinct HTTPS canonical URL', () => {
    const httpLink: PullRequestLink = {
      href: 'http://gitlab.example/group/app/-/merge_requests/42',
      canonical_url: 'http://gitlab.example/group/app/-/merge_requests/42',
      platform: 'gitlab',
      host: 'gitlab.example',
      repository_path: 'group/app',
      number: 42,
    }
    const httpsLink: PullRequestLink = {
      ...httpLink,
      href: 'https://gitlab.example/group/app/-/merge_requests/42',
      canonical_url: 'https://gitlab.example/group/app/-/merge_requests/42',
    }
    const states = {
      [pullRequestProjectionKey(httpLink)]: {
        state: 'closed' as const,
        last_refreshed_at: 1_700_000_000_000,
      },
    }

    expect(projectPullRequestLinks([httpLink], states)?.[0]).toHaveProperty('state', 'closed')
    expect(projectPullRequestLinks([httpsLink], states)?.[0]).not.toHaveProperty('state')
  })

  it('extracts daemon-cached states when immutable event logs are loaded', () => {
    const events: TaskEvent[] = [
      {
        id: 1,
        task_id: 'task-1',
        type: 'comment',
        author_id: 'agent',
        author_type: 'agent',
        created_at: 1,
        content: 'first',
        pull_request_links: [
          {
            ...selectedLink,
            state: 'closed',
            last_refreshed_at: 1_600_000_000_000,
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
      last_refreshed_at: 1_600_000_000_000,
    })
  })

  it('lets a later daemon refresh replace an older live projection without client clock input', () => {
    useTaskStore.getState().recordPullRequestState(selectedLink, 'open', 1_000)
    const events: TaskEvent[] = [
      {
        id: 2,
        task_id: 'task-1',
        type: 'comment',
        author_id: 'agent',
        author_type: 'agent',
        created_at: 2,
        content: 'later daemon state',
        pull_request_links: [
          {
            ...selectedLink,
            state: 'merged',
            last_refreshed_at: 2_000,
          },
        ],
      },
    ]

    useTaskStore.getState().setEventLogs('task-1', events)

    expect(
      useTaskStore.getState().pullRequestStates[pullRequestProjectionKey(selectedLink)],
    ).toEqual({ state: 'merged', last_refreshed_at: 2_000 })
  })
})

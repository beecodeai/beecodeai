import { beforeEach, describe, expect, it } from 'vitest'
import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events'
import {
  projectPullRequestLinks,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'

const selectedLink: PullRequestLink = {
  href: 'https://github.com/acme/app/pull/42?tab=checks',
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
})

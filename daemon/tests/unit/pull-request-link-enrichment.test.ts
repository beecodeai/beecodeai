import { describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events.js'
import { enrichTaskEventsForWire } from '../../src/services/pull-request-link-enrichment.js'

describe('pull request link wire enrichment', () => {
  it('adds derived links only to content events and preserves event order', async () => {
    const events: TaskEvent[] = [
      {
        id: 1,
        task_id: 'repo_1',
        type: 'comment',
        author_id: 'agent',
        author_type: 'agent',
        author_task_id: 'repo_1',
        created_at: 1,
        content: '[PR](https://github.com/acme/app/pull/12)',
      },
      {
        id: 2,
        task_id: 'repo_1',
        type: 'workflow_action',
        workflow_action: 'request-review',
        author_id: 'agent',
        author_type: 'agent',
        author_task_id: 'repo_1',
        created_at: 2,
        old_stage: 'developing',
        new_stage: 'reviewing',
        content: '[PR](https://github.com/acme/app/pull/12)',
      },
      {
        id: 3,
        task_id: 'repo_1',
        type: 'task_closed',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: 3,
      },
    ]

    const result = await enrichTaskEventsForWire(
      events,
      async (content) =>
        content.includes('github.com')
          ? [
              {
                href: 'https://github.com/acme/app/pull/12',
                canonical_url: 'https://github.com/acme/app/pull/12',
                platform: 'github',
                host: 'github.com',
                repository_path: 'acme/app',
                number: 12,
              },
            ]
          : [],
      () => [],
    )

    expect(result.map((event) => event.id)).toEqual([1, 2, 3])
    expect(result[0]).toMatchObject({
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonical_url: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 12,
        },
      ],
    })
    expect(result[1]).toMatchObject({
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonical_url: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 12,
        },
      ],
    })
    expect(result[2]).not.toHaveProperty('pull_request_links')
  })

  it('adds an empty link list to content stage events', async () => {
    const event: TaskEvent = {
      id: 3,
      task_id: 'repo_1',
      type: 'stage_changed',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: 3,
      old_stage: 'developing',
      new_stage: 'reviewing',
      content: '请审查。',
    }

    const [result] = await enrichTaskEventsForWire(
      [event],
      async () => [],
      () => [],
    )

    expect(result).toMatchObject({ pull_request_links: [] })
  })

  it.each(['', '   \n\t  '])('does not extract from blank comment content %j', async (content) => {
    const extract = vi.fn(async () => [])
    const event: TaskEvent = {
      id: 4,
      task_id: 'repo_1',
      type: 'comment',
      author_id: 'agent',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 4,
      content,
    }

    const [result] = await enrichTaskEventsForWire([event], extract, () => [])

    expect(extract).not.toHaveBeenCalled()
    expect(result).not.toHaveProperty('pull_request_links')
  })

  it('adds stored state and refresh time by canonical URL without contacting a platform', async () => {
    const lookup = vi.fn().mockReturnValue([
      {
        canonical_url: 'https://github.com/acme/app/pull/12',
        state: 'merged',
        last_refreshed_at: 2_000,
      },
    ])
    const event: TaskEvent = {
      id: 4,
      task_id: 'repo_1',
      type: 'comment',
      author_id: 'agent',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 4,
      content: '[PR](https://github.com/acme/app/pull/12?tab=checks#top)',
    }

    const [result] = await enrichTaskEventsForWire([event], undefined, lookup)

    expect(lookup).toHaveBeenCalledWith(['https://github.com/acme/app/pull/12'])
    expect(result).toMatchObject({
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12?tab=checks#top',
          state: 'merged',
          last_refreshed_at: 2_000,
        },
      ],
    })
  })

  it('omits both cached fields when the PR has never been viewed', async () => {
    const event: TaskEvent = {
      id: 5,
      task_id: 'repo_1',
      type: 'comment',
      author_id: 'agent',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 5,
      content: '[PR](https://github.com/acme/app/pull/12)',
    }

    const [result] = await enrichTaskEventsForWire([event], undefined, () => [])
    const link = result.type === 'comment' ? result.pull_request_links?.[0] : undefined

    expect(link).not.toHaveProperty('state')
    expect(link).not.toHaveProperty('last_refreshed_at')
  })

  it('does not query the database when content has no PR links', async () => {
    const lookup = vi.fn().mockReturnValue([])
    const event: TaskEvent = {
      id: 6,
      task_id: 'repo_1',
      type: 'comment',
      author_id: 'agent',
      author_type: 'agent',
      author_task_id: 'repo_1',
      created_at: 6,
      content: '普通评论',
    }

    await enrichTaskEventsForWire([event], undefined, lookup)

    expect(lookup).not.toHaveBeenCalled()
  })
})

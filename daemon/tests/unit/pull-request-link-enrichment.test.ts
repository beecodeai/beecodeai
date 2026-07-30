import { describe, expect, it } from 'vitest'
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
        type: 'task_closed',
        author_id: null,
        author_type: 'human',
        author_task_id: null,
        created_at: 2,
      },
    ]

    const result = await enrichTaskEventsForWire(events, async (content) =>
      content.includes('github.com')
        ? [
            {
              href: 'https://github.com/acme/app/pull/12',
              platform: 'github',
              host: 'github.com',
              repository_path: 'acme/app',
              number: 12,
            },
          ]
        : [],
    )

    expect(result.map((event) => event.id)).toEqual([1, 2])
    expect(result[0]).toMatchObject({
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 12,
        },
      ],
    })
    expect(result[1]).not.toHaveProperty('pull_request_links')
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

    const [result] = await enrichTaskEventsForWire([event], async () => [])

    expect(result).toMatchObject({ pull_request_links: [] })
  })
})

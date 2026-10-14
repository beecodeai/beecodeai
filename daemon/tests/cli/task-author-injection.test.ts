import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const author = { authorId: 529838, authorType: 'agent', authorTaskId: 1019 }

describe('task and comment author injection', () => {
  it.each([
    [
      ['task', 'create', '--repo-id', '7', '--title', 'title', '--source-event', '42'],
      'task/create',
      { repoId: 7, title: 'title', sourceEventId: 42, ...author },
    ],
    [
      [
        'task',
        'create',
        '--repo-id',
        '7',
        '--title',
        'title',
        '--parent-task-id',
        '5',
        '--source-event',
        '42',
      ],
      'task/create',
      { repoId: 7, title: 'title', parentTaskId: 5, sourceEventId: 42, ...author },
    ],
    [
      ['task', 'update', '--id', '9', '--title', 'next'],
      'task/update',
      { id: 9, title: 'next', ...author },
    ],
    [['task', 'reopen', '--id', '9'], 'task/reopen', { id: 9, ...author }],
    [
      ['task', 'auto-follow-up', '--id', '9', '--disable'],
      'task/setAutoFollowUp',
      { id: 9, enabled: false, ...author },
    ],
    [
      ['task', 'set-owner', '--id', '9', '--user-id', '7'],
      'task/setOwner',
      { id: 9, userId: 7, ...author },
    ],
    [
      ['task', 'set-owner', '--id', '9', '--clear'],
      'task/setOwner',
      { id: 9, userId: null, ...author },
    ],
    [
      ['task', 'link', '--id', '9', '--related-id', '10'],
      'task/link',
      { id: 9, relatedId: 10, ...author },
    ],
    [
      [
        'comment',
        'create',
        '--task-id',
        '9',
        '--content',
        'hello',
        '--workflow-action',
        'request-review',
      ],
      'comment/create',
      { taskId: 9, content: 'hello', workflowAction: 'request-review', ...author },
    ],
    [
      ['comment', 'create', '--task-id', '9', '--pause', '2', '--remove', '3'],
      'comment/create',
      {
        taskId: 9,
        content: '',
        agentChanges: [
          { action: 'pause_agent', agentId: 2 },
          { action: 'remove_agent', agentId: 3 },
        ],
        ...author,
      },
    ],
  ] as const)('sends %j with context-only author identity', async (argv, method, body) => {
    const { result, requests } = await runWithJsonResponse([...argv], { id: 9, ...body })

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(`https://server.example.test/control/api/${method}`)
    expect(requests[0].body).toEqual(body)
  })

  it('does not require context for task reads', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'get', '--id', '9'],
      { id: 9 },
      { env: {} },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('缺少 session context')
    expect(requests).toEqual([])
  })

  it('forwards membership changes to Server and lets it validate conflicts', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['comment', 'create', '--task-id', '9', '--pause', '2', '--remove', '2'],
      {},
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toMatchObject({
      agentChanges: [
        { action: 'pause_agent', agentId: 2 },
        { action: 'remove_agent', agentId: 2 },
      ],
    })
  })
})

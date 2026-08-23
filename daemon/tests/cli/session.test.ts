import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('session CLI', () => {
  it.each([
    [
      ['session', 'list'],
      'https://server.example.test/control/api/session/list',
      { taskId: 1019 },
      { items: [] },
    ],
    [
      ['session', 'list', '--task-id', '1001', '--agent-id', '22', '--status', 'turn-running'],
      'https://server.example.test/control/api/session/list',
      { taskId: 1001, agentId: 22, lastStatus: 'turn_running' },
      { items: [] },
    ],
    [
      ['session', 'get', '--id', '754848'],
      'https://server.example.test/control/api/session/get',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'messages', '--id', '754848', '--before-seq', '42', '--limit', '10'],
      'https://daemon.example.test/control/api/daemon/session/messages',
      { sessionId: 754848, beforeSeq: 42, limit: 10 },
      { events: [], nextCursor: 0, hasMore: false },
    ],
    [
      ['session', 'interrupt', '--id', '754848'],
      'https://daemon.example.test/control/api/daemon/session/interrupt',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'close', '--id', '754848'],
      'https://server.example.test/control/api/session/close',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'abandon', '--id', '754848'],
      'https://server.example.test/control/api/session/abandon',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'git-status', '--id', '754848'],
      'https://daemon.example.test/control/api/daemon/session/gitStatus',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'context-usage', '--id', '754848'],
      'https://daemon.example.test/control/api/daemon/session/contextUsage',
      { sessionId: 754848 },
      {},
    ],
  ] as const)('maps %j to its sole transport request', async (argv, url, body, response) => {
    const { result, requests } = await runWithJsonResponse([...argv], response)

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(url)
    expect(requests[0].body).toEqual(body)
  })

  it('prints the canonical messages envelope and page cursor', async () => {
    const { result } = await runWithJsonResponse(['session', 'messages', '--id', '754848'], {
      events: [
        {
          sessionId: 754848,
          seq: 40,
          type: 'UserPrompt',
          data: { text: 'hello' },
        },
      ],
      nextCursor: 40,
      hasMore: true,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('nextCursor: 40  hasMore: true')
    expect(result.stdout).toContain('"seq": 40')
    expect(result.stdout).not.toContain('snapshotSeq')
  })

  it('fails list before HTTP when neither argument nor context supplies taskId', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['session', 'list'],
      { items: [] },
      { env: {} },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('session list 必须提供 --task-id 或 session context')
    expect(requests).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'
import { formatTimestamp } from '../../src/cli/formatter'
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

  it('renders list rows from canonical session fields', async () => {
    const { result } = await runWithJsonResponse(['session', 'list'], {
      items: [
        {
          id: 3250,
          taskId: 43068,
          agentId: 53,
          computerId: 7,
          desiredState: 'ended',
          desiredReason: 'agent_paused',
          lastStatus: 'idle',
          lastStatusAt: 1756512345678,
          createdAt: 1756500000000,
          updatedAt: 1756512345678,
          desiredEndedAt: 1756512345678,
        },
        {
          // 未上报过 runtime 状态的结束会话：canonical 可空字段为 null
          id: 3251,
          taskId: 43068,
          agentId: 69,
          computerId: 7,
          desiredState: 'ended',
          desiredReason: null,
          lastStatus: null,
          lastStatusAt: null,
          createdAt: 1756500000000,
          updatedAt: 1756512345678,
          desiredEndedAt: null,
        },
      ],
    })

    expect(result.exitCode).toBe(0)
    const lines = result.stdout.split('\n')
    expect(lines[0]).toContain('DESIRED')
    expect(lines[0]).toContain('STATUS')
    const row = lines[1]!
    expect(row).toContain('ended')
    expect(row).toContain('idle')
    expect(row).toContain('agent_paused')
    expect(row).toContain(formatTimestamp(1756512345678))
    // canonical 字段齐全的行不应有任何未解析占位
    expect(row).not.toContain('-')
    const nullRow = lines[2]!
    expect(nullRow).toContain('ended')
    expect(nullRow).toContain('-')
  })

  it('renders get detail from canonical session fields without phantom workdir/storePath', async () => {
    const { result } = await runWithJsonResponse(['session', 'get', '--id', '3250'], {
      id: 3250,
      taskId: 43068,
      agentId: 53,
      computerId: 7,
      desiredState: 'ended',
      desiredReason: 'agent_paused',
      lastStatus: 'idle',
      lastStatusAt: 1756512345678,
      createdAt: 1756500000000,
      updatedAt: 1756512345678,
      desiredEndedAt: 1756512345678,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('期望状态')
    expect(result.stdout).toContain('ended')
    expect(result.stdout).toContain('最近状态')
    expect(result.stdout).toContain('idle')
    expect(result.stdout).toContain('agent_paused')
    expect(result.stdout).not.toContain('工作目录')
    expect(result.stdout).not.toContain('消息存储')
  })

  it.each([
    ['close', 'session/close'],
    ['abandon', 'session/abandon'],
  ] as const)('%s prints the acceptance result instead of a phantom detail table', async (cmd) => {
    const { result } = await runWithJsonResponse(['session', cmd, '--id', '3250'], {
      accepted: true,
      sessionId: 3250,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('已受理: 是')
    expect(result.stdout).toContain('sessionId: 3250')
    expect(result.stdout).not.toContain('期望状态')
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

import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const serverUrl = 'https://server.example.test/control/api'

const envelope = {
  items: [
    {
      id: 11,
      createdAt: 1700000000000,
      actorType: 'human',
      actorUserId: 7,
      actorAgentId: null,
      actorTaskId: null,
      actorName: 'Alice',
      action: 'repo/update',
      targetType: 'repo',
      targetId: '3',
      targetName: 'demo',
      outcome: 'success',
      errorCode: null,
      errorMessage: null,
      sourceIp: '203.0.113.7',
      before: { name: 'old' },
      after: { name: 'new' },
      requestId: 'req-1',
    },
  ],
  nextCursor: 'cursor-1',
  hasMore: true,
  total: 1,
}

describe('audit CLI', () => {
  it('sends every provided filter to audit/list', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'audit',
        'list',
        '--actor-user-id',
        '7',
        '--actor-agent-id',
        '9',
        '--action',
        'repo/update',
        '--target-type',
        'repo',
        '--target-id',
        '3',
        '--outcome',
        'failure',
        '--from',
        '100',
        '--to',
        '200',
        '--limit',
        '10',
        '--cursor',
        'abc',
      ],
      envelope,
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.request.url).toBe(`${serverUrl}/audit/list`)
    expect(requests[0]?.body).toEqual({
      actorUserId: 7,
      actorAgentId: 9,
      action: 'repo/update',
      targetType: 'repo',
      targetId: '3',
      outcome: 'failure',
      from: 100,
      to: 200,
      limit: 10,
      cursor: 'abc',
    })
  })

  it('sends no params and renders the TOON envelope by default', async () => {
    const { result, requests } = await runWithJsonResponse(['audit', 'list'], envelope)

    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toEqual({})
    const decoded = decode(result.stdout.trim()) as {
      items: Array<Record<string, unknown>>
      nextCursor: string | null
      hasMore: boolean
      total: number | null
    }
    expect(decoded.items[0]?.id).toBe(11)
    expect(decoded.items[0]?.createdAt).toMatch(/^2023-11-1[45]T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
    expect(decoded.hasMore).toBe(true)
    expect(decoded.total).toBe(1)
  })

  it('prints the raw Server envelope with --json', async () => {
    const { result } = await runWithJsonResponse(['--json', 'audit', 'list'], envelope)

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(envelope)
  })

  it('rejects an out-of-range limit before calling the Server', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['audit', 'list', '--limit', '0'],
      envelope,
    )

    expect(result.exitCode).not.toBe(0)
    expect(requests).toHaveLength(0)
  })
})

import { describe, expect, it } from 'vitest'
import {
  formatMemoryListXml,
  formatMemoryMutationXml,
  parseMemoryIds,
} from '../../src/cli/commands/memory.js'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('memory CLI', () => {
  it('keeps the pure ID and XML contracts', () => {
    expect(parseMemoryIds(['12,27', '31'])).toEqual([12, 27, 31])
    expect(() => parseMemoryIds('12,12')).toThrow(/重复/)
    expect(formatMemoryMutationXml({ affectedMemoryIds: [2, 3] })).toBe(
      '<memory_mutation affectedMemoryIds="2,3" />',
    )
    expect(formatMemoryListXml({ effectiveContexts: {}, items: [] })).toContain('<memory_list>')
    expect(
      formatMemoryListXml({
        effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 7 } },
        items: [
          {
            id: 12,
            scope: 'agent',
            content: '稳定认知',
            maintainedBy: 'agent',
            usedTaskCount: 2,
            lastActivatedAt: 100,
            status: 'active',
            rank: 1,
            contentTokens: 3,
          },
        ],
      }),
    ).toContain('<memory_scope scope="agent" capacityTokens="16000" usedTokens="7">')
    expect(
      formatMemoryListXml({
        effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 7 } },
        items: [
          {
            id: 12,
            scope: 'agent',
            content: '稳定认知',
            maintainedBy: 'agent',
            usedTaskCount: 2,
            lastActivatedAt: 100,
            status: 'active',
            rank: 1,
            contentTokens: 3,
          },
        ],
      }),
    ).toContain('contentTokens="3"')
  })

  it.each([
    [
      ['memory', 'list'],
      'memory/list',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019 },
    ],
    [
      ['memory', 'list', '--scope', 'repo', '--repo', '7'],
      'memory/list',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019, scopes: ['repo'], repoId: 7 },
    ],
    [
      ['memory', 'add', '--scope', 'repo', '--content', '共享'],
      'memory/add',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        scope: 'repo',
        contents: ['共享'],
      },
    ],
    [
      ['memory', 'reinforce', '--id', '1', '--id', '2,3'],
      'memory/reinforce',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019, ids: [1, 2, 3] },
    ],
    [
      ['memory', 'edit', '--id', '2', '--scope', 'repo'],
      'memory/edit',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019, id: 2, scope: 'repo' },
    ],
    [
      ['memory', 'forget', '--id', '1,2', '--id', '3'],
      'memory/forget',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019, ids: [1, 2, 3] },
    ],
  ] as const)('routes %j with its actor and parameters', async (argv, method, body) => {
    const response =
      method === 'memory/list' ? { effectiveContexts: {}, items: [] } : { affectedMemoryIds: [1] }
    const { result, requests } = await runWithJsonResponse([...argv], response)

    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`https://server.example.test/control/api/${method}`)
    expect(requests[0].body).toEqual(body)
  })
})

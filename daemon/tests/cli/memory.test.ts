import { describe, expect, it } from 'vitest'
import {
  formatMemoryListXml,
  formatMemoryMutationXml,
  formatMemoryReinforceXml,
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
    expect(
      formatMemoryReinforceXml({
        memoryId: 12,
        taskId: 1019,
        agentId: 529838,
        note: '查 <config> 再选',
        createdAt: 100,
      }),
    ).toBe(
      '<memory_reinforce memoryId="12" taskId="1019" agentId="529838" createdAt="100">\n  查 &lt;config&gt; 再选\n</memory_reinforce>',
    )
    expect(formatMemoryListXml({ effectiveContexts: {}, items: [] })).toContain('<memory_list>')
    const listXml = formatMemoryListXml({
      effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 7 } },
      items: [
        {
          id: 12,
          scope: 'agent',
          name: '配置含 & 特殊字符',
          content: '稳定认知',
          version: 3,
          usedTaskCount: 2,
          lastActivatedAt: 100,
          status: 'active',
          rank: 1,
          contentTokens: 3,
          reinforceNotes: [
            { taskId: 1019, note: '在配置选择时有效', agentId: 529838, createdAt: 99 },
          ],
        },
      ],
    })
    expect(listXml).toContain('name="配置含 &amp; 特殊字符"')
    expect(listXml).toContain('version="3"')
    expect(listXml).toContain(
      '<reinforce task="1019" agentId="529838" createdAt="99">在配置选择时有效</reinforce>',
    )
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
      ['memory', 'list', '--pool', '7'],
      'memory/list',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        scopes: ['agent'],
        memoryPoolId: 7,
      },
    ],
    [
      ['memory', 'add', '--scope', 'repo', '--name', '仓库共享稳定认知', '--content', '共享'],
      'memory/add',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        scope: 'repo',
        name: '仓库共享稳定认知',
        contents: ['共享'],
      },
    ],
    [
      ['memory', 'reinforce', '--id', '1', '--note', '实际用于定位配置'],
      'memory/reinforce',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        id: 1,
        note: '实际用于定位配置',
      },
    ],
    [
      ['memory', 'edit', '--id', '2', '--if-version', '3', '--name', '修订后的主张'],
      'memory/edit',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        id: 2,
        ifVersion: 3,
        name: '修订后的主张',
      },
    ],
    [
      ['memory', 'edit', '--id', '2', '--if-version', '3', '--scope', 'repo'],
      'memory/edit',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        id: 2,
        ifVersion: 3,
        scope: 'repo',
      },
    ],
    [
      [
        'memory',
        'add',
        '--scope',
        'repo',
        '--repo',
        '7',
        '--name',
        '跨仓共享稳定认知',
        '--content',
        '共享',
      ],
      'memory/add',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        scope: 'repo',
        repoId: 7,
        name: '跨仓共享稳定认知',
        contents: ['共享'],
      },
    ],
    [
      [
        'memory',
        'add',
        '--scope',
        'agent',
        '--pool',
        '7',
        '--name',
        '显式其他池',
        '--content',
        '共享',
      ],
      'memory/add',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        scope: 'agent',
        memoryPoolId: 7,
        name: '显式其他池',
        contents: ['共享'],
      },
    ],
    [
      ['memory', 'edit', '--id', '2', '--if-version', '3', '--scope', 'repo', '--repo', '7'],
      'memory/edit',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        id: 2,
        ifVersion: 3,
        scope: 'repo',
        repoId: 7,
      },
    ],
    [
      ['memory', 'edit', '--id', '2', '--if-version', '3', '--pool', '7'],
      'memory/edit',
      {
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1019,
        id: 2,
        ifVersion: 3,
        memoryPoolId: 7,
      },
    ],
    [
      ['memory', 'forget', '--id', '1,2', '--id', '3'],
      'memory/forget',
      { authorType: 'agent', authorId: 529838, authorTaskId: 1019, ids: [1, 2, 3] },
    ],
  ] as const)('routes %j with its actor and parameters', async (argv, method, body) => {
    const response =
      method === 'memory/list'
        ? { effectiveContexts: {}, items: [] }
        : method === 'memory/reinforce'
          ? { memoryId: 1, taskId: 1019, agentId: 529838, note: '实际用于定位配置', createdAt: 1 }
          : { affectedMemoryIds: [1] }
    const { result, requests } = await runWithJsonResponse([...argv], response)

    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`https://server.example.test/control/api/${method}`)
    expect(requests[0].body).toEqual(body)
  })

  it.each([
    ['memory', 'add', '--content', '缺少 name'],
    ['memory', 'add', '--name', '缺少 scope', '--content', '内容'],
    ['memory', 'add', '--repo', '7', '--name', '有 owner 缺 scope', '--content', '内容'],
    ['memory', 'add', '--pool', '7', '--name', '有 owner 缺 scope', '--content', '内容'],
    ['memory', 'reinforce', '--id', '1'],
    ['memory', 'reinforce', '--id', '1,2', '--note', '实际用于定位配置'],
    ['memory', 'edit', '--id', '2', '--content', '缺少 if-version'],
  ])('rejects missing required options locally without any HTTP request: %j', async (...argv) => {
    const { result, requests } = await runWithJsonResponse(argv, {})

    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
  })
})

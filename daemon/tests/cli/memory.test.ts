import { Command } from 'commander'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn(),
    output: vi.fn((result: unknown, humanize: (data: unknown) => void) => humanize(result)),
    requireAgentId: vi.fn(() => 529838),
    getAuthorTaskId: vi.fn(() => 1019),
    requireTaskId: vi.fn(() => 1019),
  }
})

import {
  formatMemoryListXml,
  formatMemoryMutationXml,
  parseMemoryIds,
  registerMemoryCommands,
} from '../../src/cli/commands/memory.js'
import { serverApiCall } from '../../src/cli/shared.js'

const state = {
  effectiveContexts: {
    agent: { capacityChars: 8000, usedChars: 6 },
    repo: { capacityChars: 8000, usedChars: 4 },
  },
  items: [
    {
      id: 2,
      scope: 'agent',
      agentId: 529838,
      repoId: null,
      content: 'A < B & C',
      maintainedBy: 'agent',
      createdTaskId: 1019,
      createdAgentId: null,
      lastUsedTaskId: null,
      usedTaskCount: 3,
      lastActivatedAt: 200,
      createdAt: 100,
      updatedAt: 200,
      deletedAt: null,
      status: 'active',
      rank: 1,
      contentChars: 6,
    },
    {
      id: 3,
      scope: 'repo',
      agentId: null,
      repoId: 7,
      content: 'repo',
      maintainedBy: 'agent',
      createdTaskId: 1019,
      createdAgentId: 529838,
      lastUsedTaskId: 1019,
      usedTaskCount: 2,
      lastActivatedAt: 210,
      createdAt: 110,
      updatedAt: 210,
      deletedAt: null,
      status: 'active',
      rank: 1,
      contentChars: 4,
    },
  ],
}

describe('memory CLI', () => {
  beforeEach(() => vi.clearAllMocks())

  it('ID 参数支持逗号、重复 option 和混合形式，并拒绝重复或非法值', () => {
    expect(parseMemoryIds('12,27')).toEqual([12, 27])
    expect(parseMemoryIds(['12', '27'])).toEqual([12, 27])
    expect(parseMemoryIds(['12,27', '31'])).toEqual([12, 27, 31])
    expect(() => parseMemoryIds('12 27')).toThrow(/逗号/)
    expect(() => parseMemoryIds('12,12')).toThrow(/重复/)
    expect(() => parseMemoryIds('0')).toThrow(/正整数/)
  })

  it('XML list 分池展示容量、scope、使用任务数并转义正文', () => {
    expect(formatMemoryListXml(state)).toBe(
      '<memory_list>\n' +
        '  <memory_scope scope="agent" capacityChars="8000" usedChars="6">\n' +
        '    <memory id="2" rank="1" status="active" maintainedBy="agent" usedTaskCount="3" contentChars="6" lastActivatedAt="200">\n' +
        '      A &lt; B &amp; C\n' +
        '    </memory>\n' +
        '  </memory_scope>\n' +
        '  <memory_scope scope="repo" capacityChars="8000" usedChars="4">\n' +
        '    <memory id="3" rank="1" status="active" maintainedBy="agent" usedTaskCount="2" contentChars="4" lastActivatedAt="210">\n' +
        '      repo\n' +
        '    </memory>\n' +
        '  </memory_scope>\n' +
        '</memory_list>',
    )
    expect(formatMemoryMutationXml({ affectedMemoryIds: [2, 3] })).toBe(
      '<memory_mutation affectedMemoryIds="2,3" />',
    )
  })

  it('list 默认请求当前 Agent 与 Task 双池，并支持单池和跨仓库读取', async () => {
    vi.mocked(serverApiCall).mockResolvedValue(state)
    for (const args of [
      ['list'],
      ['list', '--scope', 'agent'],
      ['list', '--scope', 'repo'],
      ['list', '--repo', '7'],
    ]) {
      const program = new Command().exitOverride()
      registerMemoryCommands(program)
      await program.parseAsync(['node', 'test', 'memory', ...args])
    }
    const actor = { authorType: 'agent', authorId: 529838, authorTaskId: 1019 }
    expect(serverApiCall).toHaveBeenNthCalledWith(1, 'memory/list', actor)
    expect(serverApiCall).toHaveBeenNthCalledWith(2, 'memory/list', { ...actor, scopes: ['agent'] })
    expect(serverApiCall).toHaveBeenNthCalledWith(3, 'memory/list', { ...actor, scopes: ['repo'] })
    expect(serverApiCall).toHaveBeenNthCalledWith(4, 'memory/list', {
      ...actor,
      scopes: ['repo'],
      repoId: 7,
    })
  })

  it('add 默认 Agent scope，显式 Repo scope，并只输出 mutation 回执', async () => {
    vi.mocked(serverApiCall).mockResolvedValue({ affectedMemoryIds: [2] })
    for (const args of [
      ['add', '--content', '第一条', '--content', '第二条'],
      ['add', '--scope', 'repo', '--content', '共享'],
    ]) {
      const program = new Command().exitOverride()
      registerMemoryCommands(program)
      await program.parseAsync(['node', 'test', 'memory', ...args])
    }
    const actor = { authorType: 'agent', authorId: 529838, authorTaskId: 1019 }
    expect(serverApiCall).toHaveBeenNthCalledWith(1, 'memory/add', {
      ...actor,
      contents: ['第一条', '第二条'],
    })
    expect(serverApiCall).toHaveBeenNthCalledWith(2, 'memory/add', {
      ...actor,
      scope: 'repo',
      contents: ['共享'],
    })
  })

  it('reinforce/edit/forget 传递 ID，edit 支持只移动 scope', async () => {
    vi.mocked(serverApiCall).mockResolvedValue({ affectedMemoryIds: [1] })
    for (const args of [
      ['reinforce', '--id', '1', '--id', '2,3'],
      ['edit', '--id', '1', '--content', '修正'],
      ['edit', '--id', '2', '--scope', 'repo'],
      ['forget', '--id', '1,2', '--id', '3'],
    ]) {
      const program = new Command().exitOverride()
      registerMemoryCommands(program)
      await program.parseAsync(['node', 'test', 'memory', ...args])
    }
    expect(serverApiCall).toHaveBeenNthCalledWith(
      1,
      'memory/reinforce',
      expect.objectContaining({ ids: [1, 2, 3] }),
    )
    expect(serverApiCall).toHaveBeenNthCalledWith(
      2,
      'memory/edit',
      expect.objectContaining({ id: 1, content: '修正' }),
    )
    expect(serverApiCall).toHaveBeenNthCalledWith(
      3,
      'memory/edit',
      expect.objectContaining({ id: 2, scope: 'repo' }),
    )
    expect(serverApiCall).toHaveBeenNthCalledWith(
      4,
      'memory/forget',
      expect.objectContaining({ ids: [1, 2, 3] }),
    )
  })
})

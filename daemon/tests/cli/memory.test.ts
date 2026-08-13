import { Command } from 'commander'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn(),
    output: vi.fn((result: unknown, humanize: (data: unknown) => void) => humanize(result)),
    requireAgentId: vi.fn(() => 'agent-a'),
    requireTaskId: vi.fn(() => 'task-a'),
  }
})

import {
  formatMemoryListXml,
  parseMemoryIds,
  registerMemoryCommands,
} from '../../src/cli/commands/memory.js'
import { serverApiCall } from '../../src/cli/shared.js'

const state = {
  affected_memory_ids: [2],
  effective_context: { capacity_chars: 8000, used_chars: 6 },
  memories: [
    {
      id: 2,
      agent_id: 'agent-a',
      content: 'A < B & C',
      maintained_by: 'agent',
      created_task_id: 'task-a',
      last_used_task_id: null,
      last_activated_at: 200,
      created_at: 100,
      updated_at: 200,
      deleted_at: null,
      status: 'active',
      rank: 1,
      content_chars: 6,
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
    expect(() => parseMemoryIds(['12', '12'])).toThrow(/重复/)
    expect(() => parseMemoryIds('0')).toThrow(/正整数/)
  })

  it('XML list 完整展示维护信息并转义正文', () => {
    expect(formatMemoryListXml(state)).toBe(
      '<memory_list capacity_chars="8000" used_chars="6" affected_memory_ids="2">\n' +
        '  <memory id="2" rank="1" status="active" maintained_by="agent" content_chars="6" last_activated_at="200">\n' +
        '    A &lt; B &amp; C\n' +
        '  </memory>\n' +
        '</memory_list>',
    )
  })

  it('add 支持重复 --content 并注入 Agent/Task 身份', async () => {
    vi.mocked(serverApiCall).mockResolvedValue(state)
    const program = new Command().exitOverride()
    registerMemoryCommands(program)
    await program.parseAsync([
      'node',
      'test',
      'memory',
      'add',
      '--content',
      '第一条',
      '--content',
      '第二条',
    ])
    expect(serverApiCall).toHaveBeenCalledWith('memory/add', {
      agent_id: 'agent-a',
      contents: ['第一条', '第二条'],
      author_type: 'agent',
      author_id: 'agent-a',
      author_task_id: 'task-a',
    })
  })

  it('reinforce/forget 接受重复和逗号混合 ID，edit 保持单 ID', async () => {
    vi.mocked(serverApiCall).mockResolvedValue(state)
    for (const args of [
      ['reinforce', '--id', '1', '--id', '2,3'],
      ['edit', '--id', '1', '--content', '修正'],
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
      'memory/forget',
      expect.objectContaining({ ids: [1, 2, 3] }),
    )
  })
})

/**
 * utils/markdown-mentions.ts 单元测试
 */
import { describe, expect, it } from 'vitest'
import {
  extractMentionedAgentIds,
  extractMentionedCredentialIds,
  extractMentionedRepoIds,
  extractMentionedTaskIds,
  extractMentionedUserIds,
  extractMentionLinks,
  extractMentions,
} from '../../src/utils/markdown-mentions'

describe('extractMentions', () => {
  it('parses mention ids and query parameters separately in markdown order', () => {
    expect(
      extractMentionLinks(
        '[@a](mention://agent/a?role=executor&role=reviewer) [#t](mention://task/t?source=comment) [@b](mention://agent/b)',
      ),
    ).toEqual([
      {
        kind: 'agent',
        id: 'a',
        query: [
          ['role', 'executor'],
          ['role', 'reviewer'],
        ],
      },
      { kind: 'task', id: 't', query: [['source', 'comment']] },
      { kind: 'agent', id: 'b', query: [] },
    ])
  })

  it('extracts agent and task mentions from markdown links', () => {
    const content =
      '[@agent-a](mention://agent/1) please check [#beecodeai-daemon_42](mention://task/42)'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([1])
    expect(result.task_ids).toEqual([42])
  })

  it('deduplicates agent ids', () => {
    const content = '[@agent-a](mention://agent/1) and [@agent-a](mention://agent/1) again'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([1])
  })

  it('deduplicates task ids', () => {
    const content = '[#task_1](mention://task/101) [#task_1](mention://task/101)'
    const result = extractMentions(content)
    expect(result.task_ids).toEqual([101])
  })

  it('handles empty content', () => {
    expect(extractMentions('')).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })

  it('handles content with no mentions', () => {
    const content = 'Hello world, no mentions here'
    expect(extractMentions(content)).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })

  it('ignores non-mention links', () => {
    const content = '[Google](https://google.com) [@agent](mention://agent/2)'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([2])
    expect(result.task_ids).toEqual([])
  })

  it('ignores mention links with unknown kind', () => {
    const content = '[x](mention://unknown/id)'
    expect(extractMentions(content)).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })

  it('ignores malformed mention URLs', () => {
    const content = '[x](mention://) [y](mention://agent/) [z](mention://task/)'
    expect(extractMentions(content)).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })

  it('extracts mentions nested in other elements', () => {
    const content = '> [@agent](mention://agent/2) in a blockquote'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([2])
  })

  it('extracts mentions from list items', () => {
    const content = '- [@agent1](mention://agent/3)\n- [@agent2](mention://agent/4)'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([3, 4])
  })

  it('extracts mentions from bold/italic text', () => {
    const content = '**[@agent](mention://agent/2)** and *[#task](mention://task/102)*'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([2])
    expect(result.task_ids).toEqual([102])
  })

  it('handles multiple agents and tasks', () => {
    const content = [
      '[@dev](mention://agent/5) [@designer](mention://agent/6)',
      '[#task_1](mention://task/101) [#task_2](mention://task/103)',
    ].join('\n')
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([5, 6])
    expect(result.task_ids).toEqual([101, 103])
  })

  it('extracts mentions from GFM table body cells', () => {
    const content = [
      '| 负责人 | 关联任务 |',
      '| --- | --- |',
      '| [@agent-a](mention://agent/1) | [#task_1](mention://task/101) |',
    ].join('\n')
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([1])
    expect(result.task_ids).toEqual([101])
  })

  it('extracts mentions from GFM table header cells', () => {
    const content = ['| [@agent-a](mention://agent/1) | 说明 |', '| --- | --- |'].join('\n')
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([1])
  })

  it('extracts workfile refs (computerId/id.ext) without treating them as numeric ids', () => {
    const content =
      '[db-backup.tar.gz](mention://workfile/12/345.gz) [x](mention://workfile/12/346.xlsx)'
    const result = extractMentions(content)
    expect(result.workfileRefs).toEqual([
      'mention://workfile/12/345.gz',
      'mention://workfile/12/346.xlsx',
    ])
    expect(result.agentIds).toEqual([])
    expect(result.task_ids).toEqual([])
  })

  it('deduplicates workfile refs', () => {
    const content = '[a](mention://workfile/12/345.gz) [b](mention://workfile/12/345.gz)'
    expect(extractMentions(content).workfileRefs).toEqual(['mention://workfile/12/345.gz'])
  })

  it('does not extract mentions inside fenced code blocks', () => {
    const content = '```\n[@agent-a](mention://agent/1)\n```'
    expect(extractMentions(content)).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })

  it('does not extract mentions inside inline code', () => {
    const content = '`[@agent-a](mention://agent/1)`'
    expect(extractMentions(content)).toEqual({
      agentIds: [],
      userIds: [],
      task_ids: [],
      credentialIds: [],
      repoIds: [],
      workfileRefs: [],
    })
  })
})

describe('extractMentionedAgentIds', () => {
  it('returns only agent ids', () => {
    const content = '[@agent](mention://agent/2) [#task](mention://task/102)'
    expect(extractMentionedAgentIds(content)).toEqual([2])
  })

  it('excludes boss from extracted agent ids', () => {
    const content = '[@boss](mention://agent/boss) [@agent-a](mention://agent/1)'
    expect(extractMentionedAgentIds(content)).toEqual([1])
  })

  it('returns empty array when only boss is mentioned', () => {
    const content = '[@boss](mention://agent/boss) please review'
    expect(extractMentionedAgentIds(content)).toEqual([])
  })
})

describe('extractMentionedTaskIds', () => {
  it('returns only task ids', () => {
    const content = '[@agent](mention://agent/2) [#task](mention://task/102)'
    expect(extractMentionedTaskIds(content)).toEqual([102])
  })
})

describe('extractMentionedCredentialIds', () => {
  it('returns credential ids from mentions', () => {
    const content =
      '用 [🔑 生产数据库](mention://credential/201) 和 [🔑 测试库](mention://credential/202) 分析'
    expect(extractMentionedCredentialIds(content)).toEqual([201, 202])
  })

  it('returns empty array when no credential mentioned', () => {
    const content = '[@agent](mention://agent/2) [#task](mention://task/102)'
    expect(extractMentionedCredentialIds(content)).toEqual([])
  })
})

describe('extractMentionedRepoIds', () => {
  it('returns repo ids from mentions', () => {
    const content =
      '参考 [@beecodeai](mention://repo/301) 和 [@other-repo](mention://repo/302) 的代码'
    expect(extractMentionedRepoIds(content)).toEqual([301, 302])
  })

  it('returns empty array when no repo mentioned', () => {
    const content = '[@agent](mention://agent/2) [#task](mention://task/102)'
    expect(extractMentionedRepoIds(content)).toEqual([])
  })

  it('deduplicates repo ids', () => {
    const content = '[@repo](mention://repo/303) and [@repo](mention://repo/303) again'
    expect(extractMentionedRepoIds(content)).toEqual([303])
  })

  it('extracts mentions from full extractMentions result', () => {
    const content =
      '[@agent](mention://agent/2) [@repo](mention://repo/303) [#task](mention://task/102) [@ds](mention://credential/203)'
    const result = extractMentions(content)
    expect(result.agentIds).toEqual([2])
    expect(result.repoIds).toEqual([303])
    expect(result.task_ids).toEqual([102])
    expect(result.credentialIds).toEqual([203])
  })
})

describe('@ 才算 mention', () => {
  it('带 @ 的 agent 引用被收录', () => {
    const result = extractMentions('[@agent](mention://agent/1)')
    expect(result.agentIds).toEqual([1])
  })

  it('不带 @ 的普通 agent 引用不分配', () => {
    const result = extractMentions('[agent](mention://agent/1)')
    expect(result.agentIds).toEqual([])
  })

  it('带 @ 的 user 引用被收录', () => {
    const result = extractMentions('[@boss](mention://user/1)')
    expect(result.userIds).toEqual([1])
  })

  it('不带 @ 的普通 user 引用不收录', () => {
    const result = extractMentions('[boss](mention://user/1)')
    expect(result.userIds).toEqual([])
  })

  it('user 重复只保留一个', () => {
    const result = extractMentions('[@boss](mention://user/1) [@boss](mention://user/1)')
    expect(result.userIds).toEqual([1])
  })

  it('extractMentionedUserIds 只返回 user id', () => {
    expect(
      extractMentionedUserIds('[@boss](mention://user/1) [@agent](mention://agent/2)'),
    ).toEqual([1])
  })
})

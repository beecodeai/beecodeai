/**
 * utils/markdown-mentions.ts 单元测试
 */
import { describe, expect, it } from 'vitest'
import {
  EXCLUDED_MENTION_AGENT_IDS,
  extractMentionedAgentIds,
  extractMentionedCredentialIds,
  extractMentionedRepoIds,
  extractMentionedTaskIds,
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
      '[@agent-a](mention://agent/agent-a) please check [#beecodeai-daemon_42](mention://task/beecodeai-daemon_42)'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent-a'])
    expect(result.task_ids).toEqual(['beecodeai-daemon_42'])
  })

  it('deduplicates agent ids', () => {
    const content =
      '[@agent-a](mention://agent/agent-a) and [@agent-a](mention://agent/agent-a) again'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent-a'])
  })

  it('deduplicates task ids', () => {
    const content = '[#task_1](mention://task/task_1) [#task_1](mention://task/task_1)'
    const result = extractMentions(content)
    expect(result.task_ids).toEqual(['task_1'])
  })

  it('handles empty content', () => {
    expect(extractMentions('')).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })

  it('handles content with no mentions', () => {
    const content = 'Hello world, no mentions here'
    expect(extractMentions(content)).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })

  it('ignores non-mention links', () => {
    const content = '[Google](https://google.com) [@agent](mention://agent/agent)'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent'])
    expect(result.task_ids).toEqual([])
  })

  it('ignores mention links with unknown kind', () => {
    const content = '[x](mention://unknown/id)'
    expect(extractMentions(content)).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })

  it('ignores malformed mention URLs', () => {
    const content = '[x](mention://) [y](mention://agent/) [z](mention://task/)'
    expect(extractMentions(content)).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })

  it('extracts mentions nested in other elements', () => {
    const content = '> [@agent](mention://agent/agent) in a blockquote'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent'])
  })

  it('extracts mentions from list items', () => {
    const content = '- [@agent1](mention://agent/agent1)\n- [@agent2](mention://agent/agent2)'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent1', 'agent2'])
  })

  it('extracts mentions from bold/italic text', () => {
    const content = '**[@agent](mention://agent/agent)** and *[#task](mention://task/task)*'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent'])
    expect(result.task_ids).toEqual(['task'])
  })

  it('handles multiple agents and tasks', () => {
    const content = [
      '[@dev](mention://agent/dev) [@designer](mention://agent/designer)',
      '[#task_1](mention://task/task_1) [#task_2](mention://task/task_2)',
    ].join('\n')
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['dev', 'designer'])
    expect(result.task_ids).toEqual(['task_1', 'task_2'])
  })

  it('extracts mentions from GFM table body cells', () => {
    const content = [
      '| 负责人 | 关联任务 |',
      '| --- | --- |',
      '| [@agent-a](mention://agent/agent-a) | [#task_1](mention://task/task_1) |',
    ].join('\n')
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent-a'])
    expect(result.task_ids).toEqual(['task_1'])
  })

  it('extracts mentions from GFM table header cells', () => {
    const content = ['| [@agent-a](mention://agent/agent-a) | 说明 |', '| --- | --- |'].join('\n')
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent-a'])
  })

  it('does not extract mentions inside fenced code blocks', () => {
    const content = '```\n[@agent-a](mention://agent/agent-a)\n```'
    expect(extractMentions(content)).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })

  it('does not extract mentions inside inline code', () => {
    const content = '`[@agent-a](mention://agent/agent-a)`'
    expect(extractMentions(content)).toEqual({
      agent_ids: [],
      task_ids: [],
      credential_ids: [],
      repo_ids: [],
    })
  })
})

describe('extractMentionedAgentIds', () => {
  it('returns only agent ids', () => {
    const content = '[@agent](mention://agent/agent) [#task](mention://task/task)'
    expect(extractMentionedAgentIds(content)).toEqual(['agent'])
  })

  it('excludes boss from extracted agent ids', () => {
    const content = '[@boss](mention://agent/boss) [@agent-a](mention://agent/agent-a)'
    expect(extractMentionedAgentIds(content)).toEqual(['agent-a'])
  })

  it('returns empty array when only boss is mentioned', () => {
    const content = '[@boss](mention://agent/boss) please review'
    expect(extractMentionedAgentIds(content)).toEqual([])
  })
})

describe('extractMentionedTaskIds', () => {
  it('returns only task ids', () => {
    const content = '[@agent](mention://agent/agent) [#task](mention://task/task)'
    expect(extractMentionedTaskIds(content)).toEqual(['task'])
  })
})

describe('extractMentionedCredentialIds', () => {
  it('returns credential ids from mentions', () => {
    const content =
      '用 [🔑 生产数据库](mention://credential/prod-db) 和 [🔑 测试库](mention://credential/test-db) 分析'
    expect(extractMentionedCredentialIds(content)).toEqual(['prod-db', 'test-db'])
  })

  it('returns empty array when no credential mentioned', () => {
    const content = '[@agent](mention://agent/agent) [#task](mention://task/task)'
    expect(extractMentionedCredentialIds(content)).toEqual([])
  })
})

describe('extractMentionedRepoIds', () => {
  it('returns repo ids from mentions', () => {
    const content =
      '参考 [@beecodeai](mention://repo/beecodeai) 和 [@other-repo](mention://repo/other-repo) 的代码'
    expect(extractMentionedRepoIds(content)).toEqual(['beecodeai', 'other-repo'])
  })

  it('returns empty array when no repo mentioned', () => {
    const content = '[@agent](mention://agent/agent) [#task](mention://task/task)'
    expect(extractMentionedRepoIds(content)).toEqual([])
  })

  it('deduplicates repo ids', () => {
    const content = '[@repo](mention://repo/repo) and [@repo](mention://repo/repo) again'
    expect(extractMentionedRepoIds(content)).toEqual(['repo'])
  })

  it('extracts mentions from full extractMentions result', () => {
    const content =
      '[@agent](mention://agent/agent) [@repo](mention://repo/repo) [#task](mention://task/task) [@ds](mention://credential/ds)'
    const result = extractMentions(content)
    expect(result.agent_ids).toEqual(['agent'])
    expect(result.repo_ids).toEqual(['repo'])
    expect(result.task_ids).toEqual(['task'])
    expect(result.credential_ids).toEqual(['ds'])
  })
})

describe('EXCLUDED_MENTION_AGENT_IDS', () => {
  it('contains boss', () => {
    expect(EXCLUDED_MENTION_AGENT_IDS.has('boss')).toBe(true)
  })
})

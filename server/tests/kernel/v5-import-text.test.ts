import { describe, expect, it } from 'vitest'
import {
  extractV5AttachmentRefs,
  rewriteAgentChanges,
  rewriteIdArray,
  rewriteMentions,
  rewriteV5AttachmentRefs,
} from '../../scripts/v5/import-text.js'

const maps = {
  agents: new Map([
    ['glm52', 29],
    ['example', 30],
  ]),
  tasks: new Map([
    ['beecodeai_518', 25518],
    ['beecodeai-daemon_3', 8033],
  ]),
  repos: new Map([
    ['beecodeai', 25],
    ['tmp', 27],
  ]),
  credentials: new Map([['llm-apikey', 1]]),
}

describe('rewriteMentions', () => {
  it('rewrites known task/agent/repo/credential mention ids to numbers', () => {
    const result = rewriteMentions(
      'see [#beecodeai_518](mention://task/beecodeai_518) and [@glm52](mention://agent/glm52) and [repo](mention://repo/tmp) and [key](mention://credential/llm-apikey)',
      maps,
    )
    expect(result.text).toBe(
      'see [#beecodeai_518](mention://task/25518) and [@glm52](mention://agent/29) and [repo](mention://repo/27) and [key](mention://credential/1)',
    )
    expect(result.rewritten).toBe(4)
  })

  it('keeps link display text untouched', () => {
    const result = rewriteMentions('[任意显示](mention://agent/glm52)', maps)
    expect(result.text).toBe('[任意显示](mention://agent/29)')
  })

  it('keeps mention://agent/boss and unknown/dead ids as-is', () => {
    const text =
      '[@boss](mention://agent/boss) [@deleted](mention://agent/opencode-xiaomi) [#gone](mention://task/example-example_1) [示例](mention://task/8472)'
    const result = rewriteMentions(text, maps)
    expect(result.text).toBe(text)
    expect(result.rewritten).toBe(0)
  })

  it('keeps unknown hosts (resource/comment/event) untouched', () => {
    const text =
      '[r](mention://resource/res_abc.png) [c](mention://comment/12) [占位](mention://agent/{executor})'
    expect(rewriteMentions(text, maps).text).toBe(text)
  })

  it('does not touch attachment references', () => {
    const text = '![img](mention://attachment/20260801/019ed118-5560-70ba-bf51-695eeca23abe.png)'
    expect(rewriteMentions(text, maps).text).toBe(text)
  })

  it('rewrites bare (non-link) mention urls too', () => {
    const result = rewriteMentions('提到 mention://task/beecodeai-daemon_3 了', maps)
    expect(result.text).toBe('提到 mention://task/8033 了')
  })

  it('handles empty text without error', () => {
    expect(rewriteMentions('', maps)).toEqual({ text: '', rewritten: 0, matched: 0 })
  })

  it('counts kept-unmapped mentions via matched minus rewritten', () => {
    const result = rewriteMentions(
      '[@glm52](mention://agent/glm52) [@boss](mention://agent/boss)',
      maps,
    )
    expect(result.rewritten).toBe(1)
    expect(result.matched).toBe(2)
  })
})

describe('rewriteV5AttachmentRefs', () => {
  it('rewrites only markdown attachment links to the V6 mention URI', () => {
    const text = '![img](attachment://20260801/file.png) and `attachment://20260801/code.png`'
    expect(rewriteV5AttachmentRefs(text)).toBe(
      '![img](mention://attachment/20260801/file.png) and `attachment://20260801/code.png`',
    )
  })

  it('extracts only V5 attachment links for offline import', () => {
    expect(
      extractV5AttachmentRefs('![img](attachment://20260801/file.png) `attachment://x.txt`'),
    ).toEqual(new Set(['20260801/file.png']))
  })
})

describe('rewriteIdArray', () => {
  it('maps every id and keeps json formatting', () => {
    const result = rewriteIdArray('["glm52","example"]', maps.agents, {
      label: 'tasks.agentIds',
      onUnmapped: 'throw',
    })
    expect(result.json).toBe('[29,30]')
    expect(result.dropped).toEqual([])
  })

  it('drops unmapped ids when onUnmapped=drop and reports them', () => {
    const result = rewriteIdArray('["llm-apikey","example-prod-providers"]', maps.credentials, {
      label: 'tasks.credentialIds',
      onUnmapped: 'drop',
    })
    expect(result.json).toBe('[1]')
    expect(result.dropped).toEqual(['example-prod-providers'])
  })

  it('throws on unmapped ids when onUnmapped=throw', () => {
    expect(() =>
      rewriteIdArray('["glm52","ghost"]', maps.agents, {
        label: 'tasks.agentIds',
        onUnmapped: 'throw',
      }),
    ).toThrow(/tasks\.agentIds.*ghost/)
  })

  it('throws when value is not a json array', () => {
    expect(() =>
      rewriteIdArray('"glm52"', maps.agents, { label: 'tasks.agentIds', onUnmapped: 'throw' }),
    ).toThrow(/not a JSON array/)
  })

  it('accepts empty arrays', () => {
    const result = rewriteIdArray('[]', maps.agents, { label: 'x', onUnmapped: 'throw' })
    expect(result.json).toBe('[]')
  })
})

describe('rewriteAgentChanges', () => {
  it('maps agentId/fromAgentId/toAgentId to numbers', () => {
    const input = [
      { action: 'assign_agent', agentId: 'glm52' },
      { action: 'pause_agent', agentId: 'example', fromStatus: 'active', toStatus: 'paused' },
      { action: 'assign_role', role: 'executor', fromAgentId: 'glm52', toAgentId: 'example' },
      { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'glm52' },
    ]
    const result = rewriteAgentChanges(input, maps.agents)
    expect(result.changes).toEqual([
      { action: 'assign_agent', agentId: 29 },
      { action: 'pause_agent', agentId: 30, fromStatus: 'active', toStatus: 'paused' },
      { action: 'assign_role', role: 'executor', fromAgentId: 29, toAgentId: 30 },
      { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 29 },
    ])
    expect(result.dropped).toBe(0)
  })

  it('drops entries whose agent id is unmapped and counts them', () => {
    const input = [
      { action: 'assign_agent', agentId: 'glm52' },
      { action: 'assign_agent', agentId: 'reviewer' },
      { action: 'remove_agent', agentId: 'boss', fromStatus: 'active' },
    ]
    const result = rewriteAgentChanges(input, maps.agents)
    expect(result.changes).toEqual([{ action: 'assign_agent', agentId: 29 }])
    expect(result.dropped).toBe(2)
  })
})

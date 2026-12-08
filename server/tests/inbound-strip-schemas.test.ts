import { describe, expect, it } from 'vitest'
import { pullRequestSnapshot } from '../src/pull-request-contract.js'
import {
  agentModelOptionsResponse,
  providerSelfTestResponse,
  runtimeInfoResponse,
  toolInstallResponse,
} from '../src/transient-schemas.js'

/**
 * 跨版本入站宽进：daemon 响应多字段（顶层与嵌套）被丢弃，不因未知字段整体失败。
 * 生产侧出站（Server 自产）仍 strict，未知字段继续被拒绝。
 */
describe('跨版本入站 schema 宽进', () => {
  it('toolInstallResponse 丢弃顶层未知字段', () => {
    expect(toolInstallResponse.parse({ installing: true, futureField: 1 })).toEqual({
      installing: true,
    })
  })

  it('runtimeInfoResponse 丢弃顶层与嵌套未知字段', () => {
    const parsed = runtimeInfoResponse.parse({
      items: [
        {
          type: 'claude',
          supportsBuiltinModels: false,
          included: true,
          deliveryLevel: 'required',
          execution: 'embedded',
          registered: true,
          availability: 'available',
          installable: true,
          installing: false,
          futureNested: { a: 1 },
        },
      ],
      futureTop: true,
    })
    expect(parsed).toEqual({
      items: [expect.objectContaining({ type: 'claude' })],
    })
    expect((parsed.items[0] as Record<string, unknown>).futureNested).toBeUndefined()
  })

  it('agentModelOptionsResponse 丢弃顶层与嵌套未知字段', () => {
    const parsed = agentModelOptionsResponse.parse({
      modelApis: ['anthropic.messages'],
      providerRecommendations: [],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [{ value: 'm', displayName: 'M', description: '', future: 1 }],
        emptyMessage: '',
      },
      reasoningEfforts: [null],
      toolsModes: ['ptc'],
      futureTop: true,
    })
    expect(parsed.modelApis).toEqual(['anthropic.messages'])
    expect(parsed.builtinModels.items[0]).toEqual({
      value: 'm',
      displayName: 'M',
      description: '',
    })
  })

  it('pullRequestSnapshot 丢弃顶层与嵌套未知字段', () => {
    const parsed = pullRequestSnapshot.parse({
      title: 'PR',
      body: 'PR body',
      state: 'open',
      author: null,
      isDraft: false,
      head: { label: 'feature', sha: 'abc123', futureHead: 1 },
      base: { label: 'main' },
      updatedAt: 10,
      mergeable: true,
      mergeState: 'mergeable',
      mergeConditions: [],
      changeSummary: { status: 'unavailable', reason: 'not computed' },
      futureTop: true,
    })
    expect(parsed).toMatchObject({ title: 'PR', state: 'open' })
  })

  it('Server 自产/出站 schema 仍拒绝未知字段', () => {
    expect(providerSelfTestResponse.safeParse({ results: [], futureField: 1 }).success).toBe(false)
  })
})

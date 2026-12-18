import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ selfTest: vi.fn() }))

vi.mock('../../src/services/model-provider-self-test', () => ({
  selfTestModelProvider: mocks.selfTest,
}))

import { handleProviderSelfTest } from '../../src/handlers/runtime'
import { makeHandlerCtx, RpcError } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx = makeHandlerCtx({} as SessionRegistry, 'req-1')

beforeEach(() => vi.clearAllMocks())

describe('daemon handleProviderSelfTest', () => {
  it('parses inbound, passes requestId, strips unknown fields, and parses strict outbound', async () => {
    mocks.selfTest.mockResolvedValue({
      results: [
        { modelApi: 'openai.chat', modelId: 'm', status: 'success', latencyMs: 1, reply: '收到' },
      ],
    })
    const result = (await handleProviderSelfTest(ctx, {
      apiKey: 'k',
      anthropicUrl: null,
      openaiUrl: 'http://127.0.0.1:1/v1',
      isSupportResponsesApi: false,
      modelId: 'm',
      ignored: 'x',
    })) as { results: Array<{ modelApi: string }> }
    expect(mocks.selfTest).toHaveBeenCalledWith(
      {
        apiKey: 'k',
        anthropicUrl: null,
        openaiUrl: 'http://127.0.0.1:1/v1',
        isSupportResponsesApi: false,
        modelId: 'm',
      },
      { requestId: 'req-1' },
    )
    expect(result.results[0]!.modelApi).toBe('openai.chat')
  })

  it('passes geminiUrl through and accepts google.generative-ai results', async () => {
    mocks.selfTest.mockResolvedValue({
      results: [
        {
          modelApi: 'google.generative-ai',
          modelId: 'gemini-4-hydrogen',
          status: 'success',
          latencyMs: 2,
          reply: '收到',
        },
      ],
    })
    const result = (await handleProviderSelfTest(ctx, {
      apiKey: 'k',
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: 'https://generativelanguage.googleapis.com',
      isSupportResponsesApi: false,
      modelId: 'gemini-4-hydrogen',
    })) as { results: Array<{ modelApi: string }> }
    expect(mocks.selfTest).toHaveBeenCalledWith(
      {
        apiKey: 'k',
        anthropicUrl: null,
        openaiUrl: null,
        geminiUrl: 'https://generativelanguage.googleapis.com',
        isSupportResponsesApi: false,
        modelId: 'gemini-4-hydrogen',
      },
      { requestId: 'req-1' },
    )
    expect(result.results[0]!.modelApi).toBe('google.generative-ai')
  })

  it('rejects invalid inbound params with InvalidParams', async () => {
    await expect(handleProviderSelfTest(ctx, { apiKey: '' })).rejects.toBeInstanceOf(RpcError)
  })
})

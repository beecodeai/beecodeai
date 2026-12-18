import { describe, expect, it, vi } from 'vitest'
import { ModelProviderModule } from '@/lib/sdk/modules/provider.js'

describe('ModelProviderModule.selfTest', () => {
  it('allows enough time for a real model to finish its self-test response', async () => {
    const post = vi.fn().mockResolvedValue({ results: [] })
    const provider = new ModelProviderModule({ post } as never)

    const params = {
      apiKey: 'key',
      anthropicUrl: null,
      openaiUrl: 'https://api.example.test/v1',
      geminiUrl: 'https://generativelanguage.googleapis.com',
      isSupportResponsesApi: true,
      modelId: 'reasoning-model',
    }
    await provider.selfTest(params)

    expect(post).toHaveBeenCalledWith('modelProvider/selfTest', params, 30_000)
  })
})

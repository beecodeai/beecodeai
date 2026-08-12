import { describe, expect, it, vi } from 'vitest'
import { ModelProviderModule } from '@/lib/sdk/modules/provider.js'

describe('ModelProviderModule.selfTest', () => {
  it('allows enough time for a real model to finish its self-test response', async () => {
    const post = vi.fn().mockResolvedValue({ results: [] })
    const provider = new ModelProviderModule({ post } as never)

    await provider.selfTest({ computer_id: 'computer-1', env: { OPENAI_MODEL: 'reasoning-model' } })

    expect(post).toHaveBeenCalledWith(
      'model-provider/selfTest',
      { computer_id: 'computer-1', env: { OPENAI_MODEL: 'reasoning-model' } },
      30_000,
    )
  })
})

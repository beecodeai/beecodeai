import { describe, expect, it, vi } from 'vitest'
import { AgentModule } from '@/lib/sdk/modules/agent.js'

describe('AgentModule.testMessageDelivery', () => {
  it('sends the JavaScript source with enough time for the worker timeout', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, duration_ms: 1 })
    const agent = new AgentModule({ post } as never)

    await agent.testMessageDelivery({ script: 'await fetch("https://example.com")' })

    expect(post).toHaveBeenCalledWith(
      'agent/testMessageDelivery',
      { message_delivery_script: 'await fetch("https://example.com")' },
      35_000,
    )
  })
})

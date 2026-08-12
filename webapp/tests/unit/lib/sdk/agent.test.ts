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

describe('AgentModule Computer ownership contract', () => {
  it('requires computer_id when creating an Agent', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'agent-a' })
    const agent = new AgentModule({ post } as never)

    await agent.create({ id: 'agent-a', computer_id: 'computer-a', runtime_type: 'claude' })

    expect(post).toHaveBeenCalledWith('agent/create', {
      id: 'agent-a',
      computer_id: 'computer-a',
      runtime_type: 'claude',
    })
  })

  it('copies an Agent to an explicit target Computer and new ID', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'agent-b' })
    const agent = new AgentModule({ post } as never)

    await agent.copy({ source_agent_id: 'agent-a', id: 'agent-b', computer_id: 'computer-b' })

    expect(post).toHaveBeenCalledWith('agent/copy', {
      source_agent_id: 'agent-a',
      id: 'agent-b',
      computer_id: 'computer-b',
    })
  })
})

import { describe, expect, it, vi } from 'vitest'
import { AgentModule } from '@/lib/sdk/modules/agent.js'

describe('AgentModule', () => {
  it('maps the copy source to the Server id field', async () => {
    const post = vi.fn().mockResolvedValue({})
    const agent = new AgentModule({ post } as never)

    await agent.copy({ sourceAgentId: 7, name: 'Copy', computerId: 3 })

    expect(post).toHaveBeenCalledWith('agent/copy', { id: 7, name: 'Copy', computerId: 3 })
  })
})

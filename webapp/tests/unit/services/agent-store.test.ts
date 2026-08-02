import { describe, expect, it } from 'vitest'
import { fromApi, getAgentStatus, isExternalAgent } from '@/services/agent-store.js'

describe('external Agent mapping', () => {
  it('maps delivery fields and identifies only the explicit external mode', () => {
    const agent = fromApi({
      id: 'notify',
      provider_id: '',
      builtin_model: '',
      description: 'Notify another system',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      deleted_at: null,
      created_at: 1,
      updated_at: 2,
    })

    expect(agent.messageDeliveryScript).toContain('fetch')
    expect(isExternalAgent(agent)).toBe(true)
    expect(getAgentStatus(agent, null)).toBe('外部 Agent')
    expect(isExternalAgent({ messageDeliveryMode: null })).toBe(false)
  })
})

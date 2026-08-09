import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    apiCall: vi.fn().mockResolvedValue({}),
  }
})

import { Command } from 'commander'
import { registerAgentCommands } from '../../src/cli/commands/agent.js'
import { apiCall } from '../../src/cli/shared.js'

async function runAgentCommand(args: string[]): Promise<void> {
  const program = new Command()
  registerAgentCommands(program)
  await program.parseAsync(['node', 'test', 'agent', ...args])
}

beforeEach(() => {
  vi.mocked(apiCall).mockReset()
  vi.mocked(apiCall).mockResolvedValue({})
})

describe('agent CLI external runtime params', () => {
  it('creates an external Agent with runtime_type and delivery script', async () => {
    await runAgentCommand([
      'create',
      '--id',
      'external-reviewer',
      '--runtime-type',
      'external',
      '--message-delivery-script',
      'await fetch("https://example.com")',
    ])

    expect(apiCall).toHaveBeenCalledWith('agent/create', {
      id: 'external-reviewer',
      runtime_type: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
    })
  })

  it('updates an external Agent delivery script', async () => {
    await runAgentCommand([
      'update',
      '--id',
      'external-reviewer',
      '--message-delivery-script',
      'new script',
    ])

    expect(apiCall).toHaveBeenCalledWith('agent/update', {
      id: 'external-reviewer',
      message_delivery_script: 'new script',
    })
  })
})

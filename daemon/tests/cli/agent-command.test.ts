import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn().mockResolvedValue({}),
    daemonApiCall: vi.fn().mockResolvedValue({}),
    requireSessionId: vi.fn(() => 'session-a'),
  }
})

import { Command } from 'commander'
import { registerAgentCommands } from '../../src/cli/commands/agent.js'
import { daemonApiCall, serverApiCall } from '../../src/cli/shared.js'

async function runAgentCommand(args: string[]): Promise<void> {
  const program = new Command()
  registerAgentCommands(program)
  await program.parseAsync(['node', 'test', 'agent', ...args])
}

beforeEach(() => {
  vi.mocked(serverApiCall).mockReset()
  vi.mocked(serverApiCall).mockResolvedValue({})
  vi.mocked(daemonApiCall).mockReset()
  vi.mocked(daemonApiCall).mockResolvedValue({})
})

describe('agent CLI endpoint ownership', () => {
  it('creates an external Agent only through the Server endpoint', async () => {
    await runAgentCommand([
      'create',
      '--id',
      'external-reviewer',
      '--runtime-type',
      'external',
      '--message-delivery-script',
      'await fetch("https://example.com")',
    ])

    expect(serverApiCall).toHaveBeenCalledWith('agent/create', {
      id: 'external-reviewer',
      runtime_type: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
    })
    expect(daemonApiCall).not.toHaveBeenCalled()
  })

  it('updates an external Agent only through the Server endpoint', async () => {
    await runAgentCommand([
      'update',
      '--id',
      'external-reviewer',
      '--message-delivery-script',
      'new script',
    ])

    expect(serverApiCall).toHaveBeenCalledWith('agent/update', {
      id: 'external-reviewer',
      message_delivery_script: 'new script',
    })
    expect(daemonApiCall).not.toHaveBeenCalled()
  })

  it('runs Agent self-test only through the Daemon endpoint', async () => {
    vi.mocked(daemonApiCall).mockResolvedValue({ agent_id: 'agent-a', results: [] })
    await runAgentCommand(['self-test', '--agent-id', 'agent-a'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/runtime/agent-self-test', {
      session_id: 'session-a',
      agent_id: 'agent-a',
    })
    expect(serverApiCall).not.toHaveBeenCalled()
  })
})

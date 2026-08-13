import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn().mockResolvedValue({}),
    daemonApiCall: vi.fn().mockResolvedValue({ results: [] }),
    requireSessionId: vi.fn(() => 'session-a'),
  }
})

import { Command } from 'commander'
import { registerModelProviderCommands } from '../../src/cli/commands/model-provider.js'
import { daemonApiCall, serverApiCall } from '../../src/cli/shared.js'

beforeEach(() => {
  vi.mocked(daemonApiCall).mockClear()
  vi.mocked(serverApiCall).mockClear()
})

describe('model-provider self-test CLI ownership', () => {
  it('sends only session and Provider identity to Daemon', async () => {
    const program = new Command()
    registerModelProviderCommands(program)
    await program.parseAsync(['node', 'test', 'model-provider', 'self-test', '--provider-id', 'p1'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/runtime/provider-self-test', {
      session_id: 'session-a',
      provider_id: 'p1',
    })
    expect(serverApiCall).not.toHaveBeenCalled()
  })
})

import { describe, expect, it } from 'vitest'
import { CliRuntime } from '../../src/cli/runtime'
import { resolveDaemonPort } from '../../src/cli/shared'
import { testContext } from './run-cli-test-helpers'

describe('CliRuntime session routing', () => {
  it('derives both endpoints and Server identity from the supplied context only', async () => {
    const requests: Request[] = []
    const runtime = new CliRuntime({
      argv: [],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      fetch: async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ ok: true })
      },
    })

    expect(runtime.resolveServerBaseUrl()).toBe('https://server.example.test/control')
    expect(runtime.resolveDaemonBaseUrl()).toBe('https://daemon.example.test/control')
    expect(runtime.requireAgentId()).toBe(529838)
    expect(runtime.requireTaskId()).toBe(1019)
    await runtime.serverApiCall('comment/create', { taskId: 1019 })
    expect(requests[0].headers.get('authorization')).toBe(
      'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect(requests[0].headers.get('x-beecodeai-caller-session-id')).toBe('305925')
    expect(requests[0].headers.get('x-beecodeai-session-context')).toBeNull()
  })

  it('does not consult process-like fallback values when context is absent', () => {
    const runtime = new CliRuntime({
      argv: [],
      env: { BEECODEAI_AGENT_ID: '1', BEECODEAI_TASK_ID: '2' },
      fetch,
    })

    expect(runtime.getAgentId()).toBeNull()
    expect(runtime.getAuthorTaskId()).toBeNull()
    expect(() => runtime.requireAgentId()).toThrow(/session context/)
  })

  it('prefers explicit BEECODEAI_PORT, else the deployment unit/default port', () => {
    expect(resolveDaemonPort({ BEECODEAI_PORT: '9999' })).toBe(9999)
    expect(resolveDaemonPort({})).toBe(9690)
  })
})

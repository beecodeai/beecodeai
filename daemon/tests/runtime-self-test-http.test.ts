import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

const result = { results: [] }
function createApp(operations: Parameters<typeof createRouter>[0]['runtimeSelfTestOperations']) {
  return buildApp({
    registry: new SessionRegistry({ idleTimeoutMs: 0 }),
    router: createRouter({ runtimeSelfTestOperations: operations }),
    pkg: { version: 'v', dependencies: {} },
  })
}

describe('Daemon Runtime self-test HTTP API', () => {
  it.each([
    [
      '/api/daemon/runtime/provider-self-test',
      { session_id: 's1', provider_id: 'p1' },
      'providerSelfTest',
    ],
    ['/api/daemon/runtime/agent-self-test', { session_id: 's1', agent_id: 'a1' }, 'agentSelfTest'],
  ] as const)('serves POST %s with strict identity-only body', async (path, body, owner) => {
    const operations = {
      providerSelfTest: vi.fn(async () => result),
      agentSelfTest: vi.fn(async () => ({ agent_id: 'a1', ...result })),
    }
    const response = await createApp(operations).request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'self-r1' },
      body: JSON.stringify(body),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('x-request-id')).toBe('self-r1')
    expect(await response.json()).toEqual(
      owner === 'agentSelfTest' ? { agent_id: 'a1', results: [] } : { results: [] },
    )
    expect(operations[owner]).toHaveBeenCalledTimes(1)
  })

  it('rejects unknown body fields before materialization', async () => {
    const providerSelfTest = vi.fn()
    const response = await createApp({ providerSelfTest, agentSelfTest: vi.fn() }).request(
      '/api/daemon/runtime/provider-self-test',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 's1', provider_id: 'p1', secret: 'forbidden' }),
      },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidParams' })
    expect(providerSelfTest).not.toHaveBeenCalled()
  })

  it('rejects invalid owner output instead of leaking an unstructured response', async () => {
    const response = await createApp({
      providerSelfTest: vi.fn(async () => ({ results: [], secret: 'forbidden' })),
      agentSelfTest: vi.fn(),
    }).request('/api/daemon/runtime/provider-self-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 's1', provider_id: 'p1' }),
    })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ code: 'InternalError' })
  })
})

import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

describe('computer HTTP surface', () => {
  it('serves the fixed three-segment health route and structured status', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const config = () => ({
      valid: true as const,
      config: { computerId: 859458, serverUrl: 'http://127.0.0.1:1' },
    })
    const status = {
      configuration: config(),
      register: { state: 'registered', attempt: 0 },
    }
    const app = buildApp({
      registry,
      router: createRouter({ instanceId: 'instance-current', getComputerConfig: config }),
      getComputerControlStatus: () => status as never,
    })
    const health = await app.request('/api/daemon/computer/health', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
      body: '{"computerId":859458,"instanceId":"instance-current"}',
    })
    expect(health.status).toBe(200)
    expect(health.headers.get('x-request-id')).toBe('r1')
    expect(await health.json()).toEqual({
      ok: true,
      computerId: 859458,
      instanceId: 'instance-current',
    })
    const current = await app.request('/api/daemon/status')
    expect(await current.json()).toMatchObject({ computerControl: status })
  })
  it('rejects non-POST on the three-segment route', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const config = () => ({ valid: false as const, issues: ['missing'] })
    const app = buildApp({
      registry,
      router: createRouter({ getComputerConfig: config }),
    })
    const response = await app.request('/api/daemon/computer/health')
    expect(response.status).toBe(405)
    expect(await response.json()).toMatchObject({ code: 'MethodNotAllowed' })
  })
})

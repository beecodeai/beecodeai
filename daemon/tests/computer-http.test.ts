import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

describe('computer HTTP surface', () => {
  it('reports Daemon identity and diagnostics from the single status route', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const status = {
      configuration: {
        valid: true,
        computerId: 859458,
        serverUrl: 'http://127.0.0.1:1',
        issues: [],
      },
      register: { state: 'registered', attempt: 0 },
    }
    const app = buildApp({
      registry,
      router: createRouter(),
      instanceId: 'instance-current',
      getComputerControlStatus: () => status as never,
    })
    const current = await app.request('/api/daemon/status', {
      headers: { 'x-request-id': 'r1' },
    })
    expect(current.headers.get('x-request-id')).toBe('r1')
    expect(await current.json()).toMatchObject({
      status: 'ok',
      computerId: 859458,
      instanceId: 'instance-current',
      computerControl: status,
    })
  })
  it('reports null Computer identity for invalid configuration and removes the old route', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const app = buildApp({
      registry,
      router: createRouter(),
      instanceId: 'instance-current',
      getComputerControlStatus: () =>
        ({
          configuration: { valid: false, computerId: null, serverUrl: null, issues: ['missing'] },
          register: { state: 'stopped' },
        }) as never,
    })
    const status = await app.request('/api/daemon/status')
    expect(await status.json()).toMatchObject({ computerId: null, instanceId: 'instance-current' })
    const removed = await app.request('/api/daemon/computer/health', { method: 'POST' })
    expect(removed.status).toBe(404)
    expect(await removed.json()).toMatchObject({ code: 'MethodNotFound' })
  })
})

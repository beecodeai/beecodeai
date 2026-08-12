import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

describe('computer HTTP surface', () => {
  it('serves the fixed three-segment health route and structured status', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const config = () => ({
      valid: true as const,
      config: { computer_id: 'c1', server_url: 'http://127.0.0.1:1', listen_port: 9690 },
    })
    const status = {
      configuration: { generation: 1, ...config() },
      register: { state: 'registered', attempt: 0 },
    }
    const app = buildApp({
      registry,
      router: createRouter({ getComputerConfig: config }),
      pkg: { version: 'v', dependencies: {} },
      getComputerControlStatus: () => status as never,
    })
    const health = await app.request('/api/daemon/computer/health', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
      body: '{"computer_id":"c1"}',
    })
    expect(health.status).toBe(200)
    expect(health.headers.get('x-request-id')).toBe('r1')
    expect(await health.json()).toEqual({ ok: true, computer_id: 'c1' })
    const current = await app.request('/api/status')
    expect(await current.json()).toMatchObject({ computer_control: status })
  })
  it('rejects non-POST on the three-segment route', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const config = () => ({ valid: false as const, issues: ['missing'] })
    const app = buildApp({
      registry,
      router: createRouter({ getComputerConfig: config }),
      pkg: { version: 'v', dependencies: {} },
    })
    const response = await app.request('/api/daemon/computer/health')
    expect(response.status).toBe(405)
    expect(await response.json()).toMatchObject({ code: 'MethodNotAllowed' })
  })
})

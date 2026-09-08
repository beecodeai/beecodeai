import { describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function computerConfig() {
  return {
    computerId: 859458,
    serverUrl: 'https://server.example.test',
    computerToken,
  }
}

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

  it.each([
    [undefined, 401, 'CredentialMissing'],
    ['Computer', 400, 'CredentialMalformed'],
    [`Bearer ${computerToken}`, 403, 'CredentialAudienceMismatch'],
    ['Computer 1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 401, 'ComputerTokenInvalid'],
  ])('rejects protected routes with %s', async (authorization, status, code) => {
    const app = buildApp({
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      router: createRouter({
        getComputerIdentity: () => ({ computerId: 859458, instanceId: 'instance-current' }),
      }),
      instanceId: 'instance-current',
      getComputerConfig: computerConfig,
    })
    const response = await app.request('/api/daemon/computer/verify', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ computerId: 859458, instanceId: 'instance-current' }),
    })

    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({ code })
  })

  it('accepts a case-insensitive Computer scheme and verifies both identity fields', async () => {
    const app = buildApp({
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      router: createRouter({
        getComputerIdentity: () => ({ computerId: 859458, instanceId: 'instance-current' }),
      }),
      instanceId: 'instance-current',
      getComputerConfig: computerConfig,
    })
    const request = (body: object) =>
      app.request('/api/daemon/computer/verify', {
        method: 'POST',
        headers: {
          authorization: `computer ${computerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    const success = await request({ computerId: 859458, instanceId: 'instance-current' })
    expect(success.status).toBe(200)
    expect(await success.json()).toEqual({ success: true })

    const wrongComputer = await request({ computerId: 1, instanceId: 'instance-current' })
    expect(wrongComputer.status).toBe(403)
    expect(await wrongComputer.json()).toMatchObject({
      code: 'ComputerIdentityMismatch',
      data: { expectedComputerId: 859458, actualComputerId: 1 },
    })

    const wrongInstance = await request({ computerId: 859458, instanceId: 'instance-stale' })
    expect(wrongInstance.status).toBe(409)
    expect(await wrongInstance.json()).toMatchObject({
      code: 'DaemonInstanceMismatch',
      data: { expectedInstanceId: 'instance-current', actualInstanceId: 'instance-stale' },
    })
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'

const originalEnv = { ...process.env }

describe('GET /api/daemon/status', () => {
  beforeEach(() => {
    process.env.BEECODEAI_ENV = 'dev'
    process.env.BEECODEAI_DB_PATH = 'data/codebuddy-e2e-status-test.db'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('exposes daemon env so manual e2e scripts can reject production targets', async () => {
    const app = buildApp({
      registry: { activeCount: 0 },
      router: { dispatch: async () => null },
      instanceId: 'instance-current',
      buildId: '20260816051456-6a335a4155d9',
    } as never)

    const res = await app.request('/api/daemon/status')
    const body = await res.json()
    const oldRes = await app.request('/api/status')

    expect(oldRes.status).toBe(404)
    expect(body).toMatchObject({
      status: 'ok',
      computerId: null,
      instanceId: 'instance-current',
      env: 'dev',
      buildId: '20260816051456-6a335a4155d9',
      sdkVersion: '0.3.201',
    })
    expect(body).not.toHaveProperty('version')
  })
})

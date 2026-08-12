import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'

const originalEnv = { ...process.env }

describe('GET /api/status', () => {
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
      pkg: { version: '0.1.0', dependencies: {} },
    } as never)

    const res = await app.request('/api/status')
    const body = await res.json()

    expect(body).toMatchObject({
      status: 'ok',
      env: 'dev',
    })
  })
})

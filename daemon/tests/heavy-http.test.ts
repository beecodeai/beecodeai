import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { RpcError } from '../src/errors'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

const authorization = 'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function createApp(operations: Parameters<typeof createRouter>[0]['heavyOperations']) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  return buildApp({
    registry,
    router: createRouter({ heavyOperations: operations }),
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken: authorization.slice('Computer '.length),
    }),
  })
}

describe('Daemon heavy HTTP API', () => {
  it('serves the exact route and request id with strict structured output', async () => {
    const start = vi.fn(async () => ({ name: 'build', pid: 4321, status: 'started' as const }))
    const app = createApp({ start, list: vi.fn(), stop: vi.fn() })
    const response = await app.request('/api/daemon/heavy/start', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json', 'x-request-id': 'heavy-r1' },
      body: JSON.stringify({
        name: 'build',
        argv: ['node', '', '-e', 'work()'],
        cwd: '/workspace',
        env: { PATH: '/usr/bin', EMPTY: '' },
      }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('x-request-id')).toBe('heavy-r1')
    expect(await response.json()).toEqual({ name: 'build', pid: 4321, status: 'started' })
    expect(start).toHaveBeenCalledWith('build', ['node', '', '-e', 'work()'], '/workspace', {
      PATH: '/usr/bin',
      EMPTY: '',
    })
  })

  it('rejects unknown body fields before touching the cgroup owner', async () => {
    const start = vi.fn()
    const app = createApp({ start, list: vi.fn(), stop: vi.fn() })
    const response = await app.request('/api/daemon/heavy/start', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'build',
        argv: ['node'],
        cwd: '/workspace',
        env: {},
        unexpected: true,
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidParams' })
    expect(start).not.toHaveBeenCalled()
  })

  it('surfaces a non-executable command as InvalidParams, not Internal error', async () => {
    // 命令找不到是调用方输入问题：RpcError 的 message 必须透传，不能被归成 500 Internal error。
    const start = vi.fn(async () => {
      throw new RpcError('InvalidParams', 'heavy workload exec 目标不可执行: ./missing')
    })
    const app = createApp({ start, list: vi.fn(), stop: vi.fn() })
    const response = await app.request('/api/daemon/heavy/start', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'build', argv: ['./missing'], cwd: '/workspace', env: {} }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      code: 'InvalidParams',
      message: 'heavy workload exec 目标不可执行: ./missing',
    })
  })

  it('rejects non-POST without touching the cgroup owner', async () => {
    const list = vi.fn()
    const app = createApp({ start: vi.fn(), list, stop: vi.fn() })
    const response = await app.request('/api/daemon/heavy/list')

    expect(response.status).toBe(405)
    expect(await response.json()).toMatchObject({ code: 'MethodNotAllowed' })
    expect(list).not.toHaveBeenCalled()
  })
})

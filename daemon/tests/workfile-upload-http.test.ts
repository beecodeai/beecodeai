import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { RpcError } from '../src/errors'
import { createRouter } from '../src/router-setup'
import type { WorkfileUploadService } from '../src/services/workfile-upload-service'
import { SessionRegistry } from '../src/session/registry'

const authorization = 'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function createApp(service: Partial<WorkfileUploadService>) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  return buildApp({
    registry,
    router: createRouter(),
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken: authorization.slice('Computer '.length),
    }),
    workfileUpload: service as WorkfileUploadService,
  })
}

describe('Daemon Workfile Upload HTTP API', () => {
  it('creates a file through start and returns the real path', async () => {
    const start = vi.fn(async () => ({ canonicalPath: '/data/tasks/42/files/a-k3f9a.bin' }))
    const app = createApp({ start })
    const response = await app.request('/api/daemon/workfile/upload/start', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 42, candidateName: 'a-k3f9a.bin', totalBytes: 1024 }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ canonicalPath: '/data/tasks/42/files/a-k3f9a.bin' })
    expect(start).toHaveBeenCalledWith(42, 'a-k3f9a.bin', 1024)
  })

  it('rejects an unsafe candidate name with InvalidParams', async () => {
    const start = vi.fn(async () => {
      throw new RpcError('InvalidParams', '候选文件名不合法')
    })
    const app = createApp({ start })
    const response = await app.request('/api/daemon/workfile/upload/start', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 42, candidateName: '../x', totalBytes: 1 }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidParams' })
  })

  it('passes raw chunk bytes and decoded path to the service', async () => {
    const chunk = vi.fn(async () => ({ receivedBytes: 3 }))
    const app = createApp({ chunk })
    const response = await app.request(
      '/api/daemon/workfile/upload/chunk?taskId=42&canonicalPath=%2Fdata%2Ftasks%2F42%2Ffiles%2F%E5%A4%87%E4%BB%BD.bin&offset=5',
      {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/octet-stream' },
        body: new TextEncoder().encode('abc'),
      },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ receivedBytes: 3 })
    const [taskId, path, offset, body] = chunk.mock.calls[0] as unknown as [
      number,
      string,
      number,
      Uint8Array,
    ]
    expect(taskId).toBe(42)
    expect(path).toBe('/data/tasks/42/files/备份.bin')
    expect(offset).toBe(5)
    expect(new TextDecoder().decode(body)).toBe('abc')
  })

  it('requires the computer token', async () => {
    const app = createApp({ start: vi.fn() })
    const response = await app.request('/api/daemon/workfile/upload/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 42, candidateName: 'a.bin', totalBytes: 1 }),
    })
    expect(response.status).toBe(401)
  })

  it('maps storage errors to the wire shape', async () => {
    const chunk = vi.fn(async () => {
      throw new RpcError('StorageWriteFailed', '保存到电脑失败', { cause: 'EIO: simulated' })
    })
    const app = createApp({ chunk })
    const response = await app.request(
      '/api/daemon/workfile/upload/chunk?taskId=42&canonicalPath=%2Fa.bin&offset=0',
      {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/octet-stream' },
        body: new TextEncoder().encode('abc'),
      },
    )
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({
      code: 'StorageWriteFailed',
      message: '保存到电脑失败',
      data: { cause: 'EIO: simulated' },
    })
  })

  it('cancels idempotently', async () => {
    const cancel = vi.fn(async () => ({ deleted: true as const }))
    const app = createApp({ cancel })
    const response = await app.request('/api/daemon/workfile/upload/cancel', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 42, canonicalPath: '/data/tasks/42/files/a.bin' }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ deleted: true })
    expect(cancel).toHaveBeenCalledWith(42, '/data/tasks/42/files/a.bin')
  })
})

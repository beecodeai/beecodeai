import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

const authorization = 'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function createApp(operations: Parameters<typeof createRouter>[0]['workfileOperations']) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  return buildApp({
    registry,
    router: createRouter({ workfileOperations: operations }),
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken: authorization.slice('Computer '.length),
    }),
  })
}

describe('Daemon Workfile HTTP API', () => {
  const tempRoot = join(process.cwd(), 'tmp', 'workfile-http-test')

  afterEach(() => rmSync(tempRoot, { recursive: true, force: true }))

  it('validates a Session path without logging either path', async () => {
    const validate = vi.fn(async () => ({
      canonicalPath: '/private/work/report.md',
      filename: 'report.md',
    }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp({ validate, open: vi.fn() })

    const response = await app.request('/api/daemon/workfile/validate', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 7, candidatePath: '/private/work/report.md' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      canonicalPath: '/private/work/report.md',
      filename: 'report.md',
    })
    expect(validate).toHaveBeenCalledWith(7, '/private/work/report.md')
    expect(log.mock.calls.flat().join('\n')).not.toContain('/private/work/report.md')
    log.mockRestore()
  })

  it('streams current bytes and propagates response cancellation', async () => {
    const cancel = vi.fn()
    const open = vi.fn(async () => ({
      stream: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('current'))
        },
        cancel,
      }),
      sizeBytes: 7,
    }))
    const app = createApp({ validate: vi.fn(), open })

    const response = await app.request('/api/daemon/workfile/read', {
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json',
        'x-request-id': 'workfile-r1',
      },
      body: JSON.stringify({ canonicalPath: '/private/work/report.md' }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('7')
    expect(response.headers.get('content-type')).toBeNull()
    expect(response.headers.get('x-request-id')).toBe('workfile-r1')
    await response.body?.cancel('caller stopped')
    expect(cancel).toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith('/private/work/report.md', undefined)
  })

  it('returns 206 with Content-Range and Accept-Ranges for a byte window', async () => {
    const open = vi.fn(async () => ({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(10))
          controller.close()
        },
      }),
      sizeBytes: 10,
      range: { start: 5, end: 14, total: 100 },
      acceptRanges: true,
    }))
    const app = createApp({ validate: vi.fn(), open })

    const response = await app.request('/api/daemon/workfile/read', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        canonicalPath: '/private/work/report.bin',
        range: { start: 5, end: 14 },
      }),
    })

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 5-14/100')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-length')).toBe('10')
    expect(open).toHaveBeenCalledWith('/private/work/report.bin', { start: 5, end: 14 })
  })

  it('declares Accept-Ranges on a whole-file read', async () => {
    const open = vi.fn(async () => ({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('current'))
          controller.close()
        },
      }),
      sizeBytes: 7,
      acceptRanges: true,
    }))
    const app = createApp({ validate: vi.fn(), open })

    const response = await app.request('/api/daemon/workfile/read', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ canonicalPath: '/private/work/report.md' }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-range')).toBeNull()
  })

  it('rejects an invalid byte window as InvalidParams', async () => {
    const open = vi.fn()
    const app = createApp({ validate: vi.fn(), open })

    const response = await app.request('/api/daemon/workfile/read', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        canonicalPath: '/private/work/report.bin',
        range: { start: 50, end: 10 },
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidParams' })
    expect(open).not.toHaveBeenCalled()
  })

  it('preserves Content-Length for a large binary response over real Bun HTTP', async () => {
    mkdirSync(tempRoot, { recursive: true })
    const path = join(tempRoot, 'large.md')
    writeFileSync(path, 'x'.repeat(400))
    const bytes = Bun.file(path)
    const app = createApp({
      validate: vi.fn(),
      open: vi.fn(async () => ({
        stream: bytes.stream(),
        body: bytes,
        sizeBytes: 400,
      })),
    })
    const server = Bun.serve({ port: 0, fetch: app.fetch })
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/daemon/workfile/read`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ canonicalPath: path }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-length')).toBe('400')
      expect(response.headers.get('transfer-encoding')).toBeNull()
      expect((await response.text()).length).toBe(400)
    } finally {
      server.stop(true)
    }
  })
})

import { describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

function createApp(operations: Parameters<typeof createRouter>[0]['workfileOperations']) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  return buildApp({ registry, router: createRouter({ workfileOperations: operations }) })
}

describe('Daemon Workfile HTTP API', () => {
  it('validates a Session path without logging either path', async () => {
    const validate = vi.fn(async () => ({
      canonicalPath: '/private/work/report.md',
      filename: 'report.md',
    }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp({ validate, open: vi.fn() })

    const response = await app.request('/api/daemon/workfile/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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
      mediaType: 'text/markdown; charset=utf-8',
    }))
    const app = createApp({ validate: vi.fn(), open })

    const response = await app.request('/api/daemon/workfile/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'workfile-r1' },
      body: JSON.stringify({ canonicalPath: '/private/work/report.md' }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('7')
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('x-request-id')).toBe('workfile-r1')
    await response.body?.cancel('caller stopped')
    expect(cancel).toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith('/private/work/report.md')
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { RpcError } from '../../src/errors.js'
import { Router } from '../../src/router.js'

afterEach(() => vi.restoreAllMocks())

function createApp(method: string, handler: () => Promise<unknown>) {
  const router = new Router()
  // 用 human audience 注册，走真实认证链（读方法判定需要 actor）。
  router.register(method, handler, 'human')
  return buildApp({
    deps: {
      humanAuth: {
        authenticateHumanToken: async () => ({
          audience: 'human' as const,
          userId: 1,
          authSessionId: 1,
        }),
      },
    } as ServerDependencies,
    router,
  })
}

function authenticatedRequest(app: ReturnType<typeof createApp>, path: string, init: RequestInit) {
  const headers = new Headers(init.headers)
  headers.set('authorization', 'Bearer request-logging-test-token')
  return app.request(path, { ...init, headers })
}

function structuredLines(log: ReturnType<typeof vi.spyOn>) {
  return log.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
}

describe('Server HTTP request logging', () => {
  it('serializes a successful JSON response once and logs its wire byte length', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let serializations = 0
    const wireBody = { items: ['大响应', 'response-canary'] }
    const app = createApp('test/large', async () => ({
      toJSON() {
        serializations += 1
        return wireBody
      },
    }))

    const requestBody = '{"label":"请求"}'
    const response = await authenticatedRequest(app, '/api/test/large', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'server-rid' },
      body: requestBody,
    })
    const responseText = await response.text()
    const responseBytes = Buffer.byteLength(responseText)
    const lines = structuredLines(log)
    const inbound = lines.find((line) => line.http === 'in')
    const outbound = lines.find((line) => line.http === 'out')

    expect(serializations).toBe(1)
    expect(JSON.parse(responseText)).toEqual(wireBody)
    expect(response.headers.get('content-length')).toBe(String(responseBytes))
    expect(inbound).toMatchObject({
      requestId: 'server-rid',
      reqBytes: Buffer.byteLength(requestBody),
    })
    expect(inbound).not.toHaveProperty('body')
    expect(outbound).toMatchObject({ status: 200, respBytes: responseBytes })
    expect(outbound).toHaveProperty('durationMs')
    expect(outbound).not.toHaveProperty('body')
    expect(JSON.stringify(lines)).not.toContain('response-canary')
  })

  it('preserves a JSON null response', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('test/empty', async () => null)

    const response = await authenticatedRequest(app, '/api/test/empty', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(await response.text()).toBe('null')
    expect(response.headers.get('content-length')).toBe('4')
    expect(structuredLines(log).find((line) => line.http === 'out')).toMatchObject({ respBytes: 4 })
  })

  it('preserves an undefined RPC result as an empty JSON response body', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('test/undefined', async () => undefined)

    const response = await authenticatedRequest(app, '/api/test/undefined', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('')
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(response.headers.get('content-length')).toBeNull()
    expect(structuredLines(log).find((line) => line.http === 'out')).toMatchObject({ respBytes: 0 })
  })

  it('logs a binary response from its declared length without reading it for preview', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('test/binary', async () => ({
      kind: 'binary',
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.close()
        },
      }),
      sizeBytes: 3,
      filename: 'file.bin',
      mediaType: 'application/octet-stream',
    }))

    const response = await authenticatedRequest(app, '/api/test/binary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    expect(response.headers.get('content-length')).toBe('3')
    expect(structuredLines(log).find((line) => line.http === 'out')).toMatchObject({
      respBytes: 3,
    })
  })

  it('logs the complete small error response including data', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('test/error', async () => {
      throw new RpcError('InvalidParams', 'Invalid request', {
        field: 'name',
        reason: 'error-data-canary',
      })
    })

    const response = await authenticatedRequest(app, '/api/test/error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()
    const outbound = structuredLines(log).find((line) => line.http === 'out')

    expect(response.status).toBe(400)
    expect(outbound).toMatchObject({
      status: 400,
      respBytes: Buffer.byteLength(responseText),
      body: responseText,
    })
    expect(String(outbound?.body)).toContain('error-data-canary')
  })

  it('keeps internal failure details in the stack log and out of the public 500 body', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = createApp('test/internal', async () => {
      throw new RpcError('InternalError', 'failed at /private/internal-path-canary', {
        incidentId: 'public-error-data',
      })
    })

    const response = await authenticatedRequest(app, '/api/test/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()

    expect(response.status).toBe(500)
    expect(JSON.parse(responseText)).toEqual({
      code: 'InternalError',
      message: 'Internal error',
    })
    expect(responseText).not.toContain('internal-path-canary')
    expect(error.mock.calls.flat().join('\n')).toContain('internal-path-canary')
    expect(structuredLines(log).find((line) => line.http === 'out')).toMatchObject({
      status: 500,
      body: responseText,
    })
  })

  it.each(['get', 'create', 'update'])(
    'logs credential/%s request and success metadata without credential content',
    async (action) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const app = createApp(`credential/${action}`, async () => ({
        envText: 'CREDENTIAL_RESPONSE_CANARY=secret',
      }))

      const response = await authenticatedRequest(app, `/api/credential/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"envText":"CREDENTIAL_REQUEST_CANARY=secret"}',
      })
      expect(await response.text()).toContain('CREDENTIAL_RESPONSE_CANARY')

      const emitted = log.mock.calls.flat().join('\n')
      expect(emitted).not.toContain('CREDENTIAL_REQUEST_CANARY')
      expect(emitted).not.toContain('CREDENTIAL_RESPONSE_CANARY')
    },
  )

  it('truncates only the log preview for a large error response', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const data = '界'.repeat(1_000)
    const app = createApp('test/large-error', async () => {
      throw new RpcError('InvalidParams', 'Invalid request', { data })
    })

    const response = await authenticatedRequest(app, '/api/test/large-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()
    const outbound = structuredLines(log).find((line) => line.http === 'out')

    expect(JSON.parse(responseText)).toEqual({
      code: 'InvalidParams',
      message: 'Invalid request',
      data: { data },
    })
    expect(outbound).toMatchObject({
      respBytes: Buffer.byteLength(responseText),
      bodyTruncated: true,
    })
    expect(Buffer.byteLength(String(outbound?.body))).toBeLessThanOrEqual(1024)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { Router } from '../src/router'
import { RpcError } from '../src/rpc'
import { SessionRegistry } from '../src/session/registry'

const authorization = 'Computer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

afterEach(() => vi.restoreAllMocks())

function createApp(method: string, handler: () => Promise<unknown>) {
  const router = new Router()
  router.register(method, handler)
  const app = buildApp({
    registry: new SessionRegistry({ idleTimeoutMs: 0 }),
    router,
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken: authorization.slice('Computer '.length),
    }),
  })
  return {
    request(input: RequestInfo | URL, init: RequestInit = {}) {
      const headers = new Headers(init.headers)
      headers.set('authorization', authorization)
      return app.request(input, { ...init, headers })
    },
  }
}

describe('Daemon HTTP request logging', () => {
  it('serializes a successful JSON response once and logs its wire byte length', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    let serializations = 0
    const wireBody = { items: ['大响应', 'response-canary'] }
    const app = createApp('daemon/test/large', async () => ({
      toJSON() {
        serializations += 1
        return wireBody
      },
    }))

    const requestBody = '{"label":"请求"}'
    const response = await app.request('/api/daemon/test/large', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'daemon-rid' },
      body: requestBody,
    })
    const responseText = await response.text()
    const responseBytes = Buffer.byteLength(responseText)
    const lines = log.mock.calls.map(([line]) => String(line))
    const inbound = lines.find((line) => line.includes('http=in'))
    const outbound = lines.find((line) => line.includes('http=out'))

    expect(serializations).toBe(1)
    expect(JSON.parse(responseText)).toEqual(wireBody)
    expect(response.headers.get('content-length')).toBe(String(responseBytes))
    expect(inbound).toContain(`reqBytes=${Buffer.byteLength(requestBody)}`)
    expect(inbound).not.toContain(' body=')
    expect(outbound).toContain(`respBytes=${responseBytes}`)
    expect(outbound).not.toContain(' body=')
    expect(lines.join('\n')).not.toContain('response-canary')
  })

  it('preserves the JSON null response for an undefined RPC result', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('daemon/test/empty', async () => undefined)

    const response = await app.request('/api/daemon/test/empty', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(await response.text()).toBe('null')
    expect(response.headers.get('content-length')).toBe('4')
    expect(log.mock.calls.flat().join('\n')).toContain('respBytes=4')
  })

  it('logs a binary response from its declared length without reading it for preview', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('daemon/test/binary', async () => ({
      kind: 'binary',
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.close()
        },
      }),
      sizeBytes: 3,
      mediaType: 'application/octet-stream',
    }))

    const response = await app.request('/api/daemon/test/binary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    expect(response.headers.get('content-length')).toBe('3')
    const outbound = log.mock.calls.flat().join('\n')
    expect(outbound).toContain('respBytes=3')
    expect(outbound).not.toContain(' body=')
  })

  it('logs the complete small error response including data', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const app = createApp('daemon/test/error', async () => {
      throw new RpcError('InvalidParams', 'Invalid request', {
        field: 'name',
        reason: 'error-data-canary',
      })
    })

    const response = await app.request('/api/daemon/test/error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()
    const outbound = warn.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('http=out'))

    expect(response.status).toBe(400)
    expect(outbound).toContain(`respBytes=${Buffer.byteLength(responseText)}`)
    expect(outbound).toContain(`body=${responseText}`)
    expect(outbound).toContain('error-data-canary')
  })

  it('keeps internal failure details in the stack log and out of the public 500 body', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = createApp('daemon/test/internal', async () => {
      throw new RpcError('InternalError', 'failed at /private/internal-path-canary', {
        incidentId: 'public-error-data',
      })
    })

    const response = await app.request('/api/daemon/test/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()

    expect(response.status).toBe(500)
    expect(JSON.parse(responseText)).toEqual({
      code: 'InternalError',
      message: 'Internal error',
      data: { incidentId: 'public-error-data' },
    })
    expect(responseText).not.toContain('internal-path-canary')
    const emitted = error.mock.calls.flat().join('\n')
    expect(emitted).toContain('internal-path-canary')
    expect(emitted).toContain('public-error-data')
  })

  it.each(['get', 'create', 'update'])(
    'logs credential/%s request and success metadata without credential content',
    async (action) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
      const app = createApp(`credential/${action}`, async () => ({
        envText: 'CREDENTIAL_RESPONSE_CANARY=secret',
      }))

      const response = await app.request(`/api/credential/${action}`, {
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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const data = '界'.repeat(1_000)
    const app = createApp('daemon/test/large-error', async () => {
      throw new RpcError('InvalidParams', 'Invalid request', { data })
    })

    const response = await app.request('/api/daemon/test/large-error', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const responseText = await response.text()
    const outbound = String(warn.mock.calls[0]?.[0])
    const preview = outbound.slice(
      outbound.indexOf(' body=') + ' body='.length,
      outbound.indexOf(' bodyTruncated='),
    )

    expect(JSON.parse(responseText)).toEqual({
      code: 'InvalidParams',
      message: 'Invalid request',
      data: { data },
    })
    expect(outbound).toContain(`respBytes=${Buffer.byteLength(responseText)}`)
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(1024)
    expect(outbound).toContain('bodyTruncated=true')
  })

  it('logs final byte count when an SSE response closes normally', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const app = createApp('daemon/session/messagesStream', async () => ({
      events: (async function* () {
        yield { seq: 1, type: 'message', value: 'stream-canary' }
      })(),
      close() {},
    }))

    const response = await app.request('/api/daemon/session/messagesStream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'stream-rid' },
      body: '{"sessionId":1,"afterSeq":0}',
    })
    const body = await response.text()
    const outbound = log.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.includes('http=out'))

    expect(response.status).toBe(200)
    expect(body).toContain('stream-canary')
    expect(outbound).toContain(`respBytes=${Buffer.byteLength(body)}`)
    expect(outbound).not.toContain('stream-canary')
  })

  it('logs an SSE producer failure after preserving already emitted bytes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const app = createApp('daemon/session/messagesStream', async () => ({
      events: (async function* () {
        yield { seq: 1, type: 'message', value: 'before-failure' }
        throw new Error('stream-producer-failure')
      })(),
      close() {},
    }))

    const response = await app.request('/api/daemon/session/messagesStream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'failed-stream-rid' },
      body: '{"sessionId":1,"afterSeq":0}',
    })
    const body = await response.text()
    const emitted = [...log.mock.calls, ...error.mock.calls].flat().join('\n')

    expect(body).toContain('before-failure')
    expect(emitted).toContain('rid=failed-stream-rid')
    expect(emitted).toContain(`sentBytes=${Buffer.byteLength(body)}`)
    expect(emitted).toContain('termination=failed')
    expect(emitted).toContain('stream-producer-failure')
  })
})

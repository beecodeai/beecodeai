import { request } from 'node:http'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_BODY_BYTES } from '../src/http-body'
import {
  DAEMON_HTTP_IDLE_TIMEOUT_SECONDS,
  DaemonTransport,
} from '../src/transport/daemon-transport'

const transports: DaemonTransport[] = []

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  vi.restoreAllMocks()
})

async function start(app: Hono): Promise<string> {
  const transport = new DaemonTransport({
    host: '127.0.0.1',
    port: 0,
    app,
    registry: {} as never,
  })
  transports.push(transport)
  const { port } = await transport.start()
  return `http://127.0.0.1:${port}`
}

describe('DaemonTransport wire protocol', () => {
  it('keeps long lifecycle RPC connections open beyond Bun default idle timeout', () => {
    expect(DAEMON_HTTP_IDLE_TIMEOUT_SECONDS).toBe(255)
  })

  it('returns the canonical error JSON body and echoes a client request id', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const app = new Hono()
    app.post('/upload', (c) => c.json({ ok: true }))
    const baseUrl = await start(app)

    const response = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { 'X-Request-Id': 'rid-abc' },
      body: new Uint8Array(MAX_BODY_BYTES + 1),
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('X-Request-Id')).toBe('rid-abc')
    const body = await response.text()
    expect(JSON.parse(body)).toEqual({
      code: 'PayloadTooLarge',
      message: `请求体超过 ${MAX_BODY_BYTES} 字节限制`,
    })
    expect(log.mock.calls.flat().join('\n')).toContain(`reqBytes=${MAX_BODY_BYTES + 1}`)
    expect(warn.mock.calls.flat().join('\n')).toContain(
      `respBytes=${Buffer.byteLength(body, 'utf8')}`,
    )
  })

  it('enforces the same payload limit for a chunked request without content-length', async () => {
    const app = new Hono()
    app.post('/upload', (c) => c.json({ ok: true }))
    const baseUrl = await start(app)

    const response = await postChunked(`${baseUrl}/upload`, [
      new Uint8Array(MAX_BODY_BYTES),
      new Uint8Array(1),
    ])

    expect(response.status).toBe(400)
    expect(response.body).toEqual({
      code: 'PayloadTooLarge',
      message: `请求体超过 ${MAX_BODY_BYTES} 字节限制`,
    })
  })

  it('generates a request id for the canonical error response when omitted', async () => {
    const app = new Hono()
    app.post('/upload', (c) => c.json({ ok: true }))
    const baseUrl = await start(app)

    const response = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      body: new Uint8Array(MAX_BODY_BYTES + 1),
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('X-Request-Id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })

  it('returns the canonical error JSON response when the app throws', async () => {
    const app = new Hono()
    app.onError(() => {
      throw new Error('boom')
    })
    app.get('/boom', () => {
      throw new Error('route failed')
    })
    const baseUrl = await start(app)

    const response = await fetch(`${baseUrl}/boom`, {
      headers: { 'X-Request-Id': 'rid-xyz' },
    })

    expect(response.status).toBe(400)
    expect(response.headers.get('X-Request-Id')).toBe('rid-xyz')
    expect(await response.json()).toEqual({ code: 'InternalError', message: 'Internal error' })
  })
})

function postChunked(
  url: string,
  chunks: Uint8Array[],
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST' }, (res) => {
      const responseChunks: Buffer[] = []
      res.on('data', (chunk) => responseChunks.push(Buffer.from(chunk)))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(responseChunks).toString('utf8')),
        })
      })
    })
    req.on('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

import {
  type ClientHttp2Session,
  connect as connectHttp2,
  createServer as createHttp2Server,
  constants as h2Constants,
  type IncomingHttpHeaders,
} from 'node:http2'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DaemonTunnelClient,
  type DaemonTunnelClientOptions,
  handleTunnelStream,
  mapCloseCode,
  type TunnelSocket,
} from '../../src/transport/daemon-tunnel-client'

class FakeTunnelSocket implements TunnelSocket {
  binaryType = 'arraybuffer'
  readyState = 0
  bufferedAmount = 0
  isPaused = false
  closeCount = 0
  terminateCount = 0
  pingCount = 0
  closedCode: number | undefined
  private readonly listeners: Record<'ping' | 'pong', Set<() => void>> = {
    ping: new Set(),
    pong: new Set(),
  }
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number; reason: string; wasClean?: boolean }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  send(): void {}
  close(code?: number): void {
    this.closeCount += 1
    this.closedCode = code
  }
  terminate(): void {
    this.terminateCount += 1
    if (this.readyState !== 3) this.emitClose(1006)
  }
  ping(): void {
    this.pingCount += 1
  }
  pause(): void {
    this.isPaused = true
  }
  resume(): void {
    this.isPaused = false
  }
  addEventListener(type: 'ping' | 'pong', listener: () => void): void {
    this.listeners[type].add(listener)
  }
  removeEventListener(type: 'ping' | 'pong', listener: () => void): void {
    this.listeners[type].delete(listener)
  }
  emitPong(): void {
    for (const listener of this.listeners.pong) listener()
  }
  emitOpen(): void {
    this.readyState = 1
    this.onopen?.()
  }
  emitClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

function clientWith(
  captured: FakeTunnelSocket[],
  overrides: Partial<DaemonTunnelClientOptions> = {},
): DaemonTunnelClient {
  return new DaemonTunnelClient({
    serverUrl: 'https://server.example.com:9630',
    computerId: 42,
    computerToken: '42.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    instanceId: 'instance-1',
    app: new Hono(),
    createWebSocket: (url, headers) => {
      const socket = new FakeTunnelSocket(url, headers)
      captured.push(socket)
      return socket
    },
    ...overrides,
  })
}

describe('mapCloseCode', () => {
  it('maps the server close codes to terminal/transient kinds', () => {
    expect(mapCloseCode(4401, 'bad token')).toEqual({
      code: 4401,
      reason: 'bad token',
      kind: 'token_invalid',
    })
    expect(mapCloseCode(4403, 'deleted').kind).toBe('deleted')
    expect(mapCloseCode(4409, 'superseded').kind).toBe('superseded')
    expect(mapCloseCode(1011, 'probe failed').kind).toBe('transient')
    expect(mapCloseCode(1006, 'abnormal').kind).toBe('transient')
  })
})

describe('DaemonTunnelClient.connect', () => {
  it('derives the ws url from serverUrl and sends the identity headers', () => {
    const captured: FakeTunnelSocket[] = []
    clientWith(captured, {
      serverUrl: 'https://server.example.com:9630/some/base',
      platform: 'linux',
      arch: 'x64',
      buildId: 'build-1',
    }).connect()
    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toBe('wss://server.example.com:9630/api/ws/daemon')
    expect(captured[0]!.headers).toMatchObject({
      authorization: 'Computer 42.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
      'x-beecodeai-computer-id': '42',
      'x-beecodeai-instance-id': 'instance-1',
      'x-beecodeai-platform': 'linux',
      'x-beecodeai-arch': 'x64',
      'x-beecodeai-build': 'build-1',
    })
  })

  it('keeps ws/wss serverUrl unchanged', () => {
    const captured: FakeTunnelSocket[] = []
    clientWith(captured, { serverUrl: 'http://127.0.0.1:9000' }).connect()
    expect(captured[0]!.url).toBe('ws://127.0.0.1:9000/api/ws/daemon')
  })

  it('rejects with the mapped kind when the server closes before readiness', async () => {
    const captured: FakeTunnelSocket[] = []
    const pending = clientWith(captured).connect()
    captured[0]!.emitClose(4409, 'Another instance is current')
    await expect(pending).rejects.toMatchObject({ kind: 'superseded', code: 4409 })
  })

  it('rejects deleted and token_invalid close codes with their kinds', async () => {
    const deletedSockets: FakeTunnelSocket[] = []
    const deleted = clientWith(deletedSockets).connect()
    deletedSockets[0]!.emitClose(4403, 'Computer is deleted')
    await expect(deleted).rejects.toMatchObject({ kind: 'deleted', code: 4403 })

    const tokenSockets: FakeTunnelSocket[] = []
    const token = clientWith(tokenSockets).connect()
    tokenSockets[0]!.emitClose(4401, 'ComputerTokenInvalid')
    await expect(token).rejects.toMatchObject({ kind: 'token_invalid', code: 4401 })
  })

  it('closes the socket and rejects when the connect signal aborts', async () => {
    const captured: FakeTunnelSocket[] = []
    const controller = new AbortController()
    const pending = clientWith(captured).connect(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: 'transient' })
    expect(captured[0]!.closeCount).toBeGreaterThan(0)
  })
})

describe('DaemonTunnelClient keepalive', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function connected(overrides: Partial<DaemonTunnelClientOptions> = {}): FakeTunnelSocket {
    const captured: FakeTunnelSocket[] = []
    const pending = clientWith(captured, overrides).connect()
    // 保活触发 terminate 时 ready 会 reject；这里显式吞掉，避免未处理拒绝干扰用例。
    void pending.catch(() => undefined)
    const socket = captured[0]!
    socket.emitOpen()
    return socket
  }

  it('pings on the interval and stays open while pongs arrive', async () => {
    const socket = connected()
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000)
      if (socket.terminateCount > 0) break
      socket.emitPong()
    }
    expect(socket.pingCount).toBeGreaterThanOrEqual(5)
    expect(socket.terminateCount).toBe(0)
  })

  it('terminates when the pong deadline passes', async () => {
    const socket = connected()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(socket.terminateCount).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(socket.terminateCount).toBe(1)
  })

  it('freezes the deadline while paused and does not false-kill after resume', async () => {
    const socket = connected()
    socket.pause()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(socket.terminateCount).toBe(0)
    socket.resume()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(socket.terminateCount).toBe(0)
  })

  it('terminates when a pause lasts longer than maxPauseMs', async () => {
    const socket = connected()
    socket.pause()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(socket.terminateCount).toBe(1)
  })
})

interface H2Result {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

function requestH2(
  session: ClientHttp2Session,
  headers: Record<string, string>,
  body?: string,
): Promise<H2Result> {
  return new Promise((resolve, reject) => {
    const request = session.request(headers)
    const chunks: Buffer[] = []
    let status = 0
    let responseHeaders: IncomingHttpHeaders = {}
    request.on('response', (incoming) => {
      status = Number(incoming[':status'] ?? 0)
      responseHeaders = incoming
    })
    request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on('end', () =>
      resolve({ status, headers: responseHeaders, body: Buffer.concat(chunks) }),
    )
    request.on('error', reject)
    request.end(body)
  })
}

async function startH2Server(app: Hono, onProbe: () => void) {
  const server = createHttp2Server()
  server.on('stream', (stream, headers) => {
    void handleTunnelStream(stream, headers, app, onProbe)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const session = connectHttp2(`http://127.0.0.1:${port}`)
  return {
    session,
    async close() {
      session.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('handleTunnelStream over a real h2 server', () => {
  it('serves unary JSON, preserves content-length, and fires onProbe for a successful verify', async () => {
    let probes = 0
    const app = new Hono()
    // 真实 daemon 的 jsonResponse 会显式带 content-length；这里复现同一形状。
    app.post('/api/daemon/computer/verify', () => {
      const body = JSON.stringify({ success: true })
      return new Response(body, {
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        },
      })
    })
    app.post('/api/daemon/echo', async (c) => {
      const body = await c.req.text()
      return c.json({ body })
    })
    const harness = await startH2Server(app, () => {
      probes += 1
    })
    try {
      const verify = await requestH2(
        harness.session,
        { ':method': 'POST', ':path': '/api/daemon/computer/verify' },
        JSON.stringify({ computerId: 42, instanceId: 'instance-1' }),
      )
      expect(verify.status).toBe(200)
      expect(JSON.parse(verify.body.toString())).toEqual({ success: true })
      expect(verify.headers['content-length']).toBe(String(verify.body.length))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(probes).toBe(1)

      const echo = await requestH2(
        harness.session,
        { ':method': 'POST', ':path': '/api/daemon/echo' },
        JSON.stringify({ hello: 'world' }),
      )
      expect(JSON.parse(echo.body.toString())).toEqual({ body: '{"hello":"world"}' })
    } finally {
      await harness.close()
    }
  })

  it('does not fire onProbe for a rejected verify response', async () => {
    let probes = 0
    const app = new Hono()
    app.post('/api/daemon/computer/verify', (c) => c.json({ success: false }, 403))
    const harness = await startH2Server(app, () => {
      probes += 1
    })
    try {
      const response = await requestH2(
        harness.session,
        { ':method': 'POST', ':path': '/api/daemon/computer/verify' },
        '{}',
      )
      expect(response.status).toBe(403)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(probes).toBe(0)
    } finally {
      await harness.close()
    }
  })

  it('propagates a client RST_STREAM to the request abort signal', async () => {
    let aborted = false
    const app = new Hono()
    app.post('/api/daemon/stream', (c) => {
      const signal = c.req.raw.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first\n'))
          signal.addEventListener(
            'abort',
            () => {
              aborted = true
              controller.close()
            },
            { once: true },
          )
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    })
    const harness = await startH2Server(app, () => {})
    try {
      await new Promise<void>((resolve, reject) => {
        const request = harness.session.request({
          ':method': 'POST',
          ':path': '/api/daemon/stream',
        })
        request.on('response', () => {
          setTimeout(() => {
            request.close(h2Constants.NGHTTP2_CANCEL)
            resolve()
          }, 10)
        })
        request.on('error', reject)
        request.end('{}')
      })
      const deadline = Date.now() + 2000
      while (!aborted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
      expect(aborted).toBe(true)
    } finally {
      await harness.close()
    }
  })
})

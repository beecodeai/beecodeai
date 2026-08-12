/**
 * http-bridge 协议符合性单元测试 — wire-protocol-v4 §2.3/§2.4/§9.1
 *
 * toNodeHandler 在 Hono 之前的低层路径（413 / 兜底异常）必须：
 * - 错误体为 { code, message }（不是 { error }）
 * - 所有响应回显 X-Request-Id（缺失则服务端生成）
 */

import { once } from 'node:events'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import type { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_BODY_BYTES, toNodeHandler } from '../src/http-bridge'

const realServers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(
    realServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    ),
  )
})

async function startRealServer(app: Hono) {
  const server = createServer(toNodeHandler(app))
  realServers.push(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server did not listen')
  return { server, port: address.port }
}

function fakeReq(opts: {
  method?: string
  url?: string
  headers?: Record<string, string>
  chunks: Buffer[]
}): IncomingMessage {
  const { method = 'POST', url = '/api/agent/list', headers = {}, chunks } = opts
  async function* gen(): AsyncGenerator<Buffer> {
    for (const c of chunks) yield c
  }
  const iter = gen()
  return {
    method,
    url,
    headers,
    [Symbol.asyncIterator]() {
      return iter
    },
  } as unknown as IncomingMessage
}

function fakeRes(): ServerResponse & {
  statusCode: number
  outHeaders: Record<string, string>
  body: string
} {
  const res = {
    headersSent: false,
    statusCode: 0,
    outHeaders: {} as Record<string, string>,
    body: '',
    writeHead(status: number, h?: Record<string, string>) {
      this.statusCode = status
      if (h) Object.assign(this.outHeaders, h)
      this.headersSent = true
      return this
    },
    flushHeaders() {},
    end(buf?: unknown) {
      if (buf) this.body = Buffer.isBuffer(buf) ? buf.toString() : String(buf)
    },
  }
  return res as unknown as ServerResponse & {
    statusCode: number
    outHeaders: Record<string, string>
    body: string
  }
}

function ridOf(res: { outHeaders: Record<string, string> }): string | undefined {
  return res.outHeaders['X-Request-Id'] ?? res.outHeaders['x-request-id']
}

describe('toNodeHandler — wire-protocol-v4 conformance', () => {
  it('413 PayloadTooLarge: body is { code, message } and echoes client X-Request-Id', async () => {
    const app = { fetch: vi.fn() } as unknown as Hono
    const handler = toNodeHandler(app)
    const big = Buffer.alloc(MAX_BODY_BYTES + 1)
    const req = fakeReq({ headers: { 'x-request-id': 'rid-abc' }, chunks: [big] })
    const res = fakeRes()

    await handler(req, res)

    expect(res.statusCode).toBe(413)
    expect(ridOf(res)).toBe('rid-abc')
    const body = JSON.parse(res.body) as { code: string; message: string; error?: string }
    expect(body.code).toBe('PayloadTooLarge')
    expect(typeof body.message).toBe('string')
    expect(body.message.length).toBeGreaterThan(0)
    expect(body).not.toHaveProperty('error')
    expect(app.fetch as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })

  it('413 PayloadTooLarge: generates X-Request-Id when client omits it', async () => {
    const app = { fetch: vi.fn() } as unknown as Hono
    const handler = toNodeHandler(app)
    const big = Buffer.alloc(MAX_BODY_BYTES + 1)
    const req = fakeReq({ chunks: [big] })
    const res = fakeRes()

    await handler(req, res)

    expect(res.statusCode).toBe(413)
    const rid = ridOf(res)
    expect(rid).toBeTruthy()
    expect((rid ?? '').length).toBeGreaterThan(8)
  })

  it('generic handler exception → { code:"InternalError", message } + X-Request-Id', async () => {
    const app = {
      fetch: vi.fn().mockRejectedValue(new Error('boom')),
    } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ headers: { 'x-request-id': 'rid-xyz' }, chunks: [Buffer.from('{}')] })
    const res = fakeRes()

    await handler(req, res)

    expect(res.statusCode).toBe(500)
    expect(ridOf(res)).toBe('rid-xyz')
    const body = JSON.parse(res.body) as { code: string; message: string; error?: string }
    expect(body.code).toBe('InternalError')
    expect(body).not.toHaveProperty('error')
  })
})

describe('toNodeHandler — streaming responses', () => {
  it('pipes the first chunk before the response finishes and cancels on client close', async () => {
    let cancelCalled = false
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) controller.enqueue(Buffer.from('first'))
      },
      cancel() {
        cancelCalled = true
      },
    })
    const app = {
      fetch: vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/plain' } })),
    } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ chunks: [] }) as IncomingMessage & {
      once(event: string, listener: () => void): void
    }
    req.once = vi.fn()
    const closeListeners: Array<() => void> = []
    const writes: string[] = []
    const res = fakeRes() as ServerResponse & {
      once(event: string, listener: () => void): void
      write(chunk: Buffer): boolean
      writableEnded: boolean
      destroyed: boolean
    }
    res.once = (event, listener) => {
      if (event === 'close') closeListeners.push(listener)
    }
    res.write = (chunk) => {
      writes.push(chunk.toString())
      return true
    }
    res.writableEnded = false
    res.destroyed = false

    const handling = handler(req, res)
    await vi.waitFor(() => expect(writes).toEqual(['first']))
    expect(res.body).toBe('')
    for (const listener of closeListeners) listener()
    await handling
    expect(cancelCalled).toBe(true)
  })

  it('preserves finite JSON responses', async () => {
    const app = {
      fetch: vi.fn(async () => Response.json({ ok: true })),
    } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ chunks: [] }) as IncomingMessage & {
      once(event: string, listener: () => void): void
    }
    req.once = vi.fn()
    const res = fakeRes() as ServerResponse & {
      once(event: string, listener: () => void): void
      write(chunk: Buffer): boolean
      writableEnded: boolean
      destroyed: boolean
    }
    res.once = vi.fn()
    res.write = (chunk) => {
      res.body += chunk.toString()
      return true
    }
    res.writableEnded = false
    res.destroyed = false

    await handler(req, res)

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true })
  })
})

describe('toNodeHandler — streaming failure boundaries', () => {
  it('destroys a started response when the Web reader fails without writing an error payload', async () => {
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) controller.enqueue(Buffer.from('event'))
        else controller.error(new Error('stream canary'))
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ chunks: [] }) as IncomingMessage & {
      once(event: string, listener: () => void): void
    }
    req.once = vi.fn()
    const writes: string[] = []
    let destroyed = false
    const res = fakeRes() as ServerResponse & {
      once(event: string, listener: () => void): void
      off(event: string, listener: () => void): void
      write(chunk: Buffer): boolean
      destroy(): void
      writableEnded: boolean
      destroyed: boolean
    }
    res.once = vi.fn()
    res.off = vi.fn()
    res.write = (chunk) => {
      writes.push(chunk.toString())
      return true
    }
    res.destroy = () => {
      destroyed = true
      res.destroyed = true
    }
    res.writableEnded = false
    res.destroyed = false

    await handler(req, res)

    expect(writes).toEqual(['event'])
    expect(destroyed).toBe(true)
    expect(writes.join('')).not.toContain('InternalError')
    expect(writes.join('')).not.toContain('event: error')
  })

  it('does not lose a synchronous close between write=false and drain listener setup', async () => {
    let cancelCalled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Buffer.from('event'))
      },
      cancel() {
        cancelCalled = true
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ chunks: [] }) as IncomingMessage & {
      once(event: string, listener: () => void): void
    }
    req.once = vi.fn()
    const listeners = new Map<string, Set<() => void>>()
    const res = fakeRes() as ServerResponse & {
      once(event: string, listener: () => void): void
      off(event: string, listener: () => void): void
      write(chunk: Buffer): boolean
      writableEnded: boolean
      destroyed: boolean
    }
    res.once = (event, listener) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    }
    res.off = (event, listener) => listeners.get(event)?.delete(listener)
    res.write = () => {
      for (const listener of listeners.get('close') ?? []) listener()
      return false
    }
    res.writableEnded = false
    res.destroyed = false

    await handler(req, res)

    expect(cancelCalled).toBe(true)
    expect(listeners.get('drain')?.size ?? 0).toBe(0)
  })

  it('interrupts drain on client close and cancels the Web reader', async () => {
    let cancelCalled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Buffer.from('event'))
      },
      cancel() {
        cancelCalled = true
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const handler = toNodeHandler(app)
    const req = fakeReq({ chunks: [] }) as IncomingMessage & {
      once(event: string, listener: () => void): void
    }
    req.once = vi.fn()
    const listeners = new Map<string, Set<() => void>>()
    const res = fakeRes() as ServerResponse & {
      once(event: string, listener: () => void): void
      off(event: string, listener: () => void): void
      write(chunk: Buffer): boolean
      writableEnded: boolean
      destroyed: boolean
    }
    res.once = (event, listener) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    }
    res.off = (event, listener) => listeners.get(event)?.delete(listener)
    res.write = () => false
    res.writableEnded = false
    res.destroyed = false

    const handling = handler(req, res)
    await vi.waitFor(() => expect(listeners.get('drain')?.size).toBe(1))
    for (const listener of listeners.get('close') ?? []) listener()
    await handling

    expect(cancelCalled).toBe(true)
    expect(listeners.get('drain')?.size ?? 0).toBe(0)
  })
})

describe('toNodeHandler — real network streaming', () => {
  it('delivers the first chunk while the response remains open', async () => {
    let close!: () => void
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('first'))
        close = () => controller.close()
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const { port } = await startRealServer(app)

    const first = await new Promise<{ text: string; complete: boolean }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
        let complete = false
        res.once('end', () => {
          complete = true
        })
        res.once('data', (chunk) => resolve({ text: String(chunk), complete }))
      })
      req.once('error', reject)
      req.end()
    })

    expect(first).toEqual({ text: 'first', complete: false })
    close()
  })

  it('disconnects after a started producer fails without adding an error payload', async () => {
    let fail!: () => void
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('event'))
        fail = () => controller.error(new Error('network stream canary'))
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const { port } = await startRealServer(app)

    const observed = await new Promise<{ text: string; aborted: boolean }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
        let text = ''
        res.on('data', (chunk) => {
          text += String(chunk)
          fail()
        })
        res.once('aborted', () => resolve({ text, aborted: true }))
        res.once('end', () => resolve({ text, aborted: false }))
        res.once('error', () => resolve({ text, aborted: true }))
      })
      req.once('error', reject)
      req.end()
    })

    expect(observed).toEqual({ text: 'event', aborted: true })
    expect(observed.text).not.toContain('InternalError')
    expect(observed.text).not.toContain('event: error')
  })

  it('cancels the producer after a real client abort', async () => {
    let cancelCalled = false
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        if (pulls === 1) controller.enqueue(Buffer.from('event'))
      },
      cancel() {
        cancelCalled = true
      },
    })
    const app = { fetch: vi.fn(async () => new Response(body)) } as unknown as Hono
    const { port } = await startRealServer(app)

    await new Promise<void>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
        res.once('data', () => {
          res.destroy()
          resolve()
        })
      })
      req.once('error', reject)
      req.end()
    })
    await vi.waitFor(() => expect(cancelCalled).toBe(true))
  })
})

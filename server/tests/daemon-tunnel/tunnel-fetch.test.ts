import { connect as connectHttp2, createServer, type Server } from 'node:http2'
import { afterEach, describe, expect, it } from 'vitest'
import { createTunnelFetch, DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'

const tunnelUrl = (path: string): string => `http://${DAEMON_TUNNEL_AUTHORITY}${path}`

interface Fixture {
  readonly session: ReturnType<typeof connectHttp2>
  close(): Promise<void>
}

async function startFixture(
  handler: (stream: import('node:http2').ServerHttp2Stream, path: string) => void,
): Promise<Fixture> {
  const server: Server = createServer()
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    handler(stream, String(headers[':path'] ?? '/'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('ServerAddressUnavailable')
  const session = connectHttp2(`http://127.0.0.1:${address.port}`)
  return {
    session,
    async close() {
      session.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 上限守卫：未收口时快速失败，不让用例挂满 vitest 超时。 */
async function settleWithin<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('HUNG: promise did not settle')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function nextRead(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 2000) {
  return settleWithin(
    reader.read().then(
      (result) => ({ kind: result.done ? ('done' as const) : ('data' as const) }),
      (error: Error) => ({ kind: 'error' as const, message: error.message }),
    ),
    ms,
  )
}

/** 读到响应体报错为止；正常结束则抛错（该用例要求必须报错）。 */
async function expectBodyError(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms = 2000,
): Promise<string> {
  const deadline = Date.now() + ms
  for (;;) {
    const outcome = await nextRead(reader, Math.max(100, deadline - Date.now()))
    if (outcome.kind === 'error') return outcome.message
    if (outcome.kind === 'done') throw new Error('body ended without error')
  }
}

const fixtures: Fixture[] = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()))
})
async function fixture(
  handler: (stream: import('node:http2').ServerHttp2Stream, path: string) => void,
): Promise<Fixture> {
  const created = await startFixture(handler)
  fixtures.push(created)
  return created
}
const hang = (): void => {}

describe('createTunnelFetch: pre-response 收口', () => {
  it('abort before response rejects instead of hanging forever', async () => {
    const { session } = await fixture(hang)
    const tunnelFetch = createTunnelFetch(session)
    const controller = new AbortController()
    const started = Date.now()
    const timer = setTimeout(() => controller.abort(), 150)
    const outcome = await settleWithin(
      tunnelFetch(tunnelUrl('/api/daemon/status'), { signal: controller.signal }).then(
        () => 'resolved',
        (error: Error) => `rejected:${error.name}`,
      ),
    )
    clearTimeout(timer)
    expect(outcome).toBe('rejected:AbortError')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('a pre-aborted signal rejects deterministically', async () => {
    const { session } = await fixture(hang)
    const tunnelFetch = createTunnelFetch(session)
    const controller = new AbortController()
    controller.abort()
    const outcome = await settleWithin(
      tunnelFetch(tunnelUrl('/api/daemon/status'), { signal: controller.signal }).then(
        () => 'resolved',
        (error: Error) => `rejected:${error.name}`,
      ),
    )
    expect(outcome).toBe('rejected:AbortError')
  })

  it('session destroy before response rejects with TunnelStreamClosed', async () => {
    const { session } = await fixture(hang)
    const tunnelFetch = createTunnelFetch(session)
    const pending = tunnelFetch(tunnelUrl('/api/daemon/status'))
    setTimeout(() => session.destroy(), 100)
    const outcome = await settleWithin(
      pending.then(
        () => 'resolved',
        (error: Error) => `rejected:${error.message}`,
      ),
    )
    expect(outcome).toBe('rejected:TunnelStreamClosed')
  })
})

describe('createTunnelFetch: 正常路径不被守卫误伤', () => {
  it('resolves a normal response and a second request on the same session', async () => {
    const { session } = await fixture((stream, path) => {
      stream.respond({ ':status': 200, 'content-type': 'text/plain' })
      stream.end(path === '/b' ? 'second' : 'first')
    })
    const tunnelFetch = createTunnelFetch(session)
    const first = await settleWithin(tunnelFetch(tunnelUrl('/a')))
    expect(first.status).toBe(200)
    expect(await first.text()).toBe('first')
    const second = await settleWithin(tunnelFetch(tunnelUrl('/b')))
    expect(await second.text()).toBe('second')
  })

  it('resolves a no-body response', async () => {
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 204 })
      stream.end()
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/empty')))
    expect(response.status).toBe(204)
    expect(response.body).toBeNull()
  })

  it('consumer body cancel does not reject and aborts the upstream stream', async () => {
    const cancelled: string[] = []
    const { session } = await fixture((stream, path) => {
      stream.respond({ ':status': 200 })
      stream.write('chunk')
      stream.on('close', () => cancelled.push(path))
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/stream')))
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('chunk')
    await reader.cancel()
    const deadline = Date.now() + 2000
    while (cancelled.length === 0 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10))
    expect(cancelled).toEqual(['/stream'])
  })
})

describe('createTunnelFetch: mid-body 与 post-headers（与直接 HTTP 一致）', () => {
  it('caller abort after headers errors the response body', async () => {
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 200 })
      stream.write('part')
    })
    const controller = new AbortController()
    const response = await settleWithin(
      createTunnelFetch(session)(tunnelUrl('/stream'), { signal: controller.signal }),
    )
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('part')
    controller.abort()
    const outcome = await nextRead(reader)
    expect(outcome).toMatchObject({ kind: 'error', message: 'Daemon tunnel request aborted' })
  })

  it('transport teardown mid-body errors the response body', async () => {
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 200 })
      stream.write('part')
      setTimeout(() => stream.session?.destroy(), 100)
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/stream')))
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('part')
    const outcome = await nextRead(reader)
    expect(outcome).toMatchObject({ kind: 'error', message: 'TunnelStreamClosed' })
  })

  it('content-length mismatch errors the response body', async () => {
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 200, 'content-length': '100' })
      stream.write('part')
      setTimeout(() => stream.end(), 60)
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/short')))
    await expectBodyError(response.body!.getReader())
  })

  it('peer stream error mid-body errors the response body', async () => {
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 200 })
      stream.write('part')
      setTimeout(() => stream.destroy(new Error('daemon response stream failed')), 60)
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/broken')))
    await expectBodyError(response.body!.getReader())
  })

  it('resolves a complete body when the session is destroyed in the same tick', async () => {
    const body = 'complete-body'
    const { session } = await fixture((stream) => {
      const serverSession = stream.session
      stream.respond({ ':status': 200, 'content-length': String(body.length) })
      stream.end(body)
      serverSession?.destroy()
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/done')))
    expect(await response.text()).toBe(body)
  })

  it('delivers a slow-consumed body in full', async () => {
    const chunkCount = 64
    const { session } = await fixture((stream) => {
      stream.respond({ ':status': 200 })
      for (let i = 0; i < chunkCount; i += 1) stream.write('chunk-'.repeat(256))
      stream.end()
    })
    const response = await settleWithin(createTunnelFetch(session)(tunnelUrl('/large')))
    const reader = response.body!.getReader()
    const chunks: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      await new Promise((r) => setTimeout(r, 1))
    }
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).length).toBe(chunkCount * 1536)
  })
})

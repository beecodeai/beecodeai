/**
 * Upload HTTP bridge — large attachments must bypass the generic 10 MiB
 * in-memory request collector.
 */
import { once } from 'node:events'
import { readdir, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app-builder'
import { toNodeHandler } from '../src/http-bridge'

const MEBIBYTE = 1024 * 1024

describe('upload streaming bridge', () => {
  const servers: ReturnType<typeof createServer>[] = []
  const testDir = join(process.cwd(), 'data', 'upload-stream-bridge-test')
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.BEECODEAI_ENV = 'dev'
    process.env.BEECODEAI_DIR = testDir
  })

  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )
    process.env = { ...originalEnv }
    await rm(testDir, { recursive: true, force: true })
  })

  async function startServer() {
    const app = buildApp({
      registry: { activeCount: 0 },
      router: { dispatch: async () => null },
      pkg: { version: '0.1.0', dependencies: {} },
    })
    const server = createServer(toNodeHandler(app))
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('test server did not bind a TCP port')
    return `http://127.0.0.1:${address.port}`
  }

  it('accepts a 12 MiB multipart upload without concatenating the request body', async () => {
    const origin = await startServer()

    const concat = vi.spyOn(Buffer, 'concat')
    const form = new FormData()
    form.append(
      'file',
      new Blob([Buffer.alloc(12 * MEBIBYTE)], { type: 'application/octet-stream' }),
      'artifact.bin',
    )

    const response = await fetch(`${origin}/api/upload`, {
      method: 'POST',
      body: form,
      headers: { Origin: 'http://127.0.0.1:15173' },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-expose-headers')).toContain('X-Request-Id')
    await expect(response.json()).resolves.toMatchObject({
      path: expect.stringMatching(/^\d{8}\/.+\.bin$/),
    })
    // Node may concatenate the tiny JSON response internally. The upload body
    // itself must never be combined into one buffer.
    expect(
      concat.mock.calls.some(
        ([chunks]) =>
          (chunks as Uint8Array[]).reduce((total, chunk) => total + chunk.byteLength, 0) >=
          12 * MEBIBYTE,
      ),
    ).toBe(false)
  })

  it('rejects an oversized upload before writing an attachment', async () => {
    process.env.BEECODEAI_UPLOAD_MAX_BYTES = '1024'
    const origin = await startServer()

    const form = new FormData()
    form.append('file', new Blob([Buffer.alloc(128 * 1024)]), 'too-large.bin')
    const response = await fetch(`${origin}/api/upload`, {
      method: 'POST',
      body: form,
      headers: { Origin: 'http://127.0.0.1:15173' },
    })

    expect(response.status).toBe(413)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    await expect(response.json()).resolves.toMatchObject({
      code: 'PayloadTooLarge',
      max_bytes: 1024,
    })
  })

  it('enforces the configured limit while receiving a chunked multipart body', async () => {
    process.env.BEECODEAI_UPLOAD_MAX_BYTES = '1024'
    const origin = await startServer()
    const boundary = 'streaming-test-boundary'
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        `${origin}/api/upload`,
        {
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          )
        },
      )
      req.on('error', reject)
      req.write(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunked.bin"\r\n\r\n`,
      )
      req.write(Buffer.alloc(2 * 1024))
      req.end(`\r\n--${boundary}--\r\n`)
    })

    expect(response.status).toBe(413)
    expect(JSON.parse(response.body)).toMatchObject({ code: 'PayloadTooLarge', max_bytes: 1024 })
  })

  it('keeps successful concurrent uploads independent', async () => {
    const origin = await startServer()
    const responses = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const form = new FormData()
        form.append('file', new Blob([Buffer.alloc(1024, n)]), `parallel-${n}.bin`)
        const response = await fetch(`${origin}/api/upload`, { method: 'POST', body: form })
        return response.json() as Promise<{ path: string; size: number }>
      }),
    )

    expect(new Set(responses.map((response) => response.path)).size).toBe(3)
    expect(responses.map((response) => response.size)).toEqual([1024, 1024, 1024])
  })

  it('settles a client-aborted stream without leaving temporary objects', async () => {
    const app = buildApp({
      registry: { activeCount: 0 },
      router: { dispatch: async () => null },
      pkg: { version: '0.1.0', dependencies: {} },
    })
    const settled: Array<{ destroyed: boolean; headersSent: boolean }> = []
    let markReceived: (() => void) | undefined
    const received = new Promise<void>((resolve) => {
      markReceived = resolve
    })
    const handler = toNodeHandler(app)
    const server = createServer(async (req, res) => {
      markReceived?.()
      await handler(req, res)
      settled.push({ destroyed: res.destroyed, headersSent: res.headersSent })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('test server did not bind a TCP port')
    const boundary = 'abort-test-boundary'

    const req = request(`http://127.0.0.1:${address.port}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    })
    req.on('error', () => undefined)
    req.write(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="abort.bin"\r\n\r\n`,
    )
    req.write(Buffer.alloc(8 * 1024))
    await received
    const uploadRoot = join(testDir, 'uploads')
    await vi.waitFor(async () => {
      const dates = await readdir(uploadRoot)
      const files = await Promise.all(dates.map((date) => readdir(join(uploadRoot, date))))
      expect(files.flat().some((name) => name.endsWith('.uploading'))).toBe(true)
    })
    req.destroy()
    await vi.waitFor(() => expect(settled).toHaveLength(1))
    const dates = await readdir(uploadRoot)
    const files = await Promise.all(dates.map((date) => readdir(join(uploadRoot, date))))

    expect(settled[0]).toEqual({ destroyed: true, headersSent: false })
    expect(files.flat().filter((name) => name.endsWith('.uploading'))).toEqual([])
  })
})

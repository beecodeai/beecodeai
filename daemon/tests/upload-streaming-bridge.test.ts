/**
 * Upload HTTP bridge — large attachments must bypass the generic 10 MiB
 * in-memory request collector.
 */
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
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

  it('accepts a 12 MiB multipart upload without concatenating the request body', async () => {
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

    const concat = vi.spyOn(Buffer, 'concat')
    const form = new FormData()
    form.append(
      'file',
      new Blob([Buffer.alloc(12 * MEBIBYTE)], { type: 'application/octet-stream' }),
      'artifact.bin',
    )

    const response = await fetch(`http://127.0.0.1:${address.port}/api/upload`, {
      method: 'POST',
      body: form,
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      path: expect.stringMatching(/^\d{8}\/.+\.bin$/),
    })
    // Node may concatenate the tiny JSON response internally. The upload body
    // itself must never be combined into one buffer.
    expect(
      concat.mock.calls.some(([chunks]) =>
        (chunks as Uint8Array[]).some((chunk) => chunk.byteLength >= 12 * MEBIBYTE),
      ),
    ).toBe(false)
  })

  it('rejects an oversized upload before writing an attachment', async () => {
    process.env.BEECODEAI_UPLOAD_MAX_BYTES = '1024'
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

    const form = new FormData()
    form.append('file', new Blob([Buffer.alloc(128 * 1024)]), 'too-large.bin')
    const response = await fetch(`http://127.0.0.1:${address.port}/api/upload`, {
      method: 'POST',
      body: form,
    })

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toMatchObject({
      code: 'PayloadTooLarge',
      max_bytes: 1024,
    })
  })
})

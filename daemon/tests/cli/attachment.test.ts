import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { testContext } from './run-cli-test-helpers'

const tempDir = join('tmp', 'cli-attachment-test')

describe('attachment CLI', () => {
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

  it('uploads multipart bytes through injected Server fetch with session identity', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'note.txt')
    writeFileSync(path, 'hello')
    let request: { url: string; init?: RequestInit } | undefined
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async (input, init) => {
        request = { url: input, init }
        return Response.json({
          attachmentRef: 'mention://attachment/20260813/note.txt',
          filename: 'note.txt',
          mediaType: 'text/plain; charset=utf-8',
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('markdownRef')
    expect(request?.url).toBe('https://server.example.test/control/api/attachment/upload')
    expect(new Headers(request?.init?.headers).get('authorization')).toBe(
      'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect(new Headers(request?.init?.headers).get('x-beecodeai-caller-session-id')).toBe('305925')
    expect(new Headers(request?.init?.headers).get('x-beecodeai-session-context')).toBeNull()
    expect(request).toBeDefined()
    const form = request!.init?.body as unknown as FormData
    expect(form.get('taskId')).toBe('1019')
    expect((form.get('file') as File).name).toBe('note.txt')
    expect(await (form.get('file') as File).text()).toBe('hello')
  })

  it('returns a paste-ready image reference for uploads', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'shot.png')
    writeFileSync(path, 'png')
    const result = await runCli({
      argv: ['--json', 'attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        Response.json({
          attachmentRef: 'mention://attachment/20260813/shot.png',
          filename: 'shot.png',
          mediaType: 'image/png',
        }),
    })

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      markdownRef: '![shot.png](mention://attachment/20260813/shot.png)',
    })
  })

  it('returns a paste-ready markdown reference from attachment metadata', async () => {
    const result = await runCli({
      argv: ['--json', 'attachment', 'get', '--id', '42'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      fetch: async () =>
        Response.json({
          id: '42',
          attachmentRef: 'mention://attachment/20260813/report.md',
          filename: '报告.md',
          mediaType: 'text/markdown; charset=utf-8',
        }),
    })

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      markdownRef: '[报告.md](mention://attachment/20260813/report.md)',
    })
  })

  it('fails upload before HTTP without context', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'note.txt')
    writeFileSync(path, 'hello')
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: {},
      attachmentFetch: async () => {
        throw new Error('must not fetch')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('缺少 session context')
    expect(result.requests).toEqual([])
  })

  it('rejects an oversized upload before opening HTTP', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'large.bin')
    writeFileSync(path, Buffer.alloc(10 * 1024 * 1024 + 1))
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => {
        throw new Error('must not fetch')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('长期附件最大 10 MiB')
    expect(result.stderr).toContain('workfile')
    expect(result.requests).toEqual([])
  })

  it('reports a missing file with the original stat error', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'missing.txt')
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => {
        throw new Error('must not fetch')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('ENOENT')
    expect(result.requests).toEqual([])
  })

  it('rejects a directory before opening HTTP', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'folder')
    mkdirSync(path, { recursive: true })
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => {
        throw new Error('must not fetch')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('附件必须是常规文件')
    expect(result.requests).toEqual([])
  })

  it('downloads binary bytes through injected fetch and reports the target', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'note.bin')
    const result = await runCli({
      argv: [
        '--json',
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/note.txt',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        new Response(Buffer.from('hello'), {
          headers: { 'content-type': 'application/octet-stream' },
        }),
    })

    expect(result.exitCode).toBe(0)
    expect(result.requests[0]).toMatchObject({
      url: 'https://server.example.test/control/api/attachment/20260813/note.txt',
      method: 'GET',
    })
    expect(readFileSync(target)).toEqual(Buffer.from('hello'))
  })

  it('removes the output when the response ends before its declared length', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'short.bin')
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/note.txt',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('short'))
              controller.close()
            },
          }),
          { headers: { 'content-length': '10' } },
        ),
    })

    expect(result.exitCode).toBe(1)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('rejects an oversized declared download before reading its body', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'large.bin')
    let cancelled = false
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/large.bin',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true
            },
          }),
          {
            headers: { 'content-length': String(25 * 1024 * 1024 + 1) },
          },
        ),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('25 MiB')
    expect(cancelled).toBe(true)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('cancels the response body when the declared download length is invalid', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'invalid-length.bin')
    let cancelled = false
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/invalid-length.bin',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true
            },
          }),
          { headers: { 'content-length': 'invalid' } },
        ),
    })

    expect(result.exitCode).toBe(1)
    expect(cancelled).toBe(true)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('stops an unknown-length download at 25 MiB plus one byte and removes the partial file', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'chunked.bin')
    let cancelled = false
    const chunk = new Uint8Array(1024 * 1024)
    let emitted = 0
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/chunked.bin',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (emitted++ < 25) controller.enqueue(chunk)
              else controller.enqueue(new Uint8Array(1))
            },
            cancel() {
              cancelled = true
            },
          }),
        ),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('25 MiB')
    expect(cancelled).toBe(true)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('does not infer PayloadTooLarge from a non-JSON 413 response', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'large.bin')
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/large.bin',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => new Response('too large', { status: 413 }),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('HTTP 413')
  })

  it('propagates caller cancellation to an in-progress download', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'cancelled.bin')
    const abort = new AbortController()
    let upstreamAborted = false
    let markFetchStarted: (() => void) | undefined
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve
    })
    const running = runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/slow.bin',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      signal: abort.signal,
      attachmentFetch: async (input, init) => {
        const request = new Request(input, init)
        markFetchStarted?.()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
            request.signal.addEventListener(
              'abort',
              () => {
                upstreamAborted = true
                controller.error(request.signal.reason)
              },
              { once: true },
            )
          },
        })
        return new Response(body)
      },
    })
    await fetchStarted
    abort.abort()
    const result = await running

    expect(result.exitCode).toBe(1)
    expect(upstreamAborted).toBe(true)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('creates a missing output directory before writing the download', async () => {
    const target = join(tempDir, 'nested', 'deep', 'note.bin')
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/note.txt',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => new Response(Buffer.from('hello')),
    })

    expect(result.exitCode).toBe(0)
    expect(readFileSync(target)).toEqual(Buffer.from('hello'))
  })

  it('fails without overwriting an existing output file', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'exists.bin')
    writeFileSync(target, 'keep')
    const result = await runCli({
      argv: [
        'attachment',
        'download',
        '--ref',
        'mention://attachment/20260813/note.txt',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      attachmentFetch: async () => new Response(Buffer.from('hello')),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('输出文件已存在')
    expect(result.requests).toEqual([])
    expect(readFileSync(target, 'utf8')).toBe('keep')
  })
})

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    let request: Request | undefined
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      fetch: async (input, init) => {
        request = new Request(input, init)
        return Response.json({ attachmentRef: 'attachment://20260813/note.txt' })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(request?.url).toBe('https://server.example.test/control/api/attachment/upload')
    expect(request?.headers.get('x-beecodeai-session-context')).toBe(testContext)
    expect(request).toBeDefined()
    const form = await request!.formData()
    expect(form.get('taskId')).toBe('1019')
    expect(await (form.get('file') as File).text()).toBe('hello')
  })

  it('fails upload before HTTP without context', async () => {
    mkdirSync(tempDir, { recursive: true })
    const path = join(tempDir, 'note.txt')
    writeFileSync(path, 'hello')
    const result = await runCli({
      argv: ['attachment', 'upload', '--file', path],
      env: {},
      fetch: async () => {
        throw new Error('must not fetch')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('缺少 session context')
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
        'attachment://20260813/note.txt',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      fetch: async () =>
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
})

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { testContext } from './run-cli-test-helpers'

const tempDir = resolve('tmp', 'cli-workfile-test')

/** 文件不在本机时的 workfile/get 响应：没有 canonicalPath，下载继续走中转。 */
const noLocalCopy = () =>
  Response.json({
    workfileRef: 'mention://workfile/12/345.md',
    filename: 'latest.md',
    mediaType: 'text/markdown',
  })

function relayedResponse(body = 'current', contentType = 'text/markdown'): Response {
  return new Response(body, {
    headers: { 'content-length': String(body.length), 'content-type': contentType },
  })
}

describe('workfile CLI', () => {
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }))

  it('creates a Workfile from a path resolved against the invocation cwd', async () => {
    mkdirSync(join(tempDir, 'reports'), { recursive: true })
    writeFileSync(join(tempDir, 'reports', 'latest.md'), 'current')
    let body: unknown
    const result = await runCli({
      argv: ['--json', 'workfile', 'create', '--file', 'reports/latest.md'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async (input, init) => {
        body = await new Request(input, init).json()
        return Response.json({
          workfileRef: 'mention://workfile/12/345.md',
          filename: 'latest.md',
          mediaType: 'text/markdown; charset=utf-8',
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(body).toEqual({
      sessionId: 305925,
      candidatePath: join(tempDir, 'reports', 'latest.md'),
    })
    expect(JSON.parse(result.stdout)).toMatchObject({
      workfileRef: 'mention://workfile/12/345.md',
      markdownRef: '[latest.md](mention://workfile/12/345.md)',
    })
  })

  it('uses an image reference for image Workfiles and a plain link without mediaType', async () => {
    mkdirSync(tempDir, { recursive: true })
    writeFileSync(join(tempDir, 'shot.png'), 'png')
    const image = await runCli({
      argv: ['--json', 'workfile', 'create', '--file', 'shot.png'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () =>
        Response.json({
          workfileRef: 'mention://workfile/12/346.png',
          filename: 'shot.png',
          mediaType: 'image/png',
        }),
    })
    expect(image.exitCode).toBe(0)
    expect(JSON.parse(image.stdout)).toMatchObject({
      markdownRef: '![shot.png](mention://workfile/12/346.png)',
    })

    // 旧 Server 没有 mediaType：按普通链接处理，不猜扩展名。
    const legacy = await runCli({
      argv: ['--json', 'workfile', 'create', '--file', 'shot.png'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () =>
        Response.json({ workfileRef: 'mention://workfile/12/347.png', filename: 'shot.png' }),
    })
    expect(legacy.exitCode).toBe(0)
    expect(JSON.parse(legacy.stdout)).toMatchObject({
      markdownRef: '[shot.png](mention://workfile/12/347.png)',
    })
  })

  it('copies a same-computer Workfile from disk without relaying its content', async () => {
    mkdirSync(tempDir, { recursive: true })
    const source = join(tempDir, 'source.md')
    writeFileSync(source, 'current')
    const target = join(tempDir, 'copy.md')
    let binaryFetches = 0

    const result = await runCli({
      argv: [
        '--json',
        'workfile',
        'download',
        '--ref',
        'mention://workfile/1/345.md',
        '--output',
        target,
      ],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () =>
        Response.json({ canonicalPath: source, mediaType: 'text/markdown; charset=utf-8' }),
      attachmentFetch: async () => {
        binaryFetches += 1
        throw new Error('same-computer download must not relay')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe('current')
    expect(binaryFetches).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      path: target,
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 7,
    })
    expect(result.requests).toEqual([
      { url: 'https://server.example.test/control/api/workfile/get', method: 'POST' },
    ])
  })

  it('reports WorkfileUnavailable when the local file is gone or replaced by a symlink', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'copy.md')
    const removed = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/1/345.md', '--output', target],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () => Response.json({ canonicalPath: join(tempDir, 'gone.md') }),
      attachmentFetch: async () => {
        throw new Error('must not relay')
      },
    })
    expect(removed.exitCode).toBe(1)
    expect(removed.stderr).toContain('WorkfileUnavailable')
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
    expect(readdirSync(tempDir)).toEqual([])

    const outside = join(tempDir, 'outside.md')
    writeFileSync(outside, 'outside')
    const link = join(tempDir, 'link.md')
    symlinkSync(outside, link)
    const swapped = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/1/345.md', '--output', target],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () => Response.json({ canonicalPath: link }),
      attachmentFetch: async () => {
        throw new Error('must not relay')
      },
    })
    expect(swapped.exitCode).toBe(1)
    expect(swapped.stderr).toContain('WorkfileUnavailable')
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
  })

  it('relays when workfile/get has no local path', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'remote.md')
    let metadataCalls = 0
    const result = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/12/345.md', '--output', target],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () => {
        metadataCalls += 1
        return noLocalCopy()
      },
      attachmentFetch: async () => relayedResponse(),
    })

    expect(result.exitCode).toBe(0)
    expect(metadataCalls).toBe(1)
    expect(readFileSync(target, 'utf8')).toBe('current')
  })

  it('keeps relaying in program-token mode without asking for metadata', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'program.md')
    let metadataCalls = 0
    const result = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/12/345.md', '--output', target],
      env: {
        BEECODEAI_PROGRAM_TOKEN: 'program-token',
        BEECODEAI_SERVER_URL: 'https://server.example.test',
      },
      cwd: tempDir,
      fetch: async () => {
        metadataCalls += 1
        return noLocalCopy()
      },
      attachmentFetch: async () => relayedResponse(),
    })

    expect(result.exitCode).toBe(0)
    expect(metadataCalls).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe('current')
  })

  it('downloads multiple chunks atomically without overwriting an existing target', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'latest.md')
    const download = () =>
      runCli({
        argv: ['workfile', 'download', '--ref', 'mention://workfile/12/345.md', '--output', target],
        env: { BEECODEAI_SESSION_CONTEXT: testContext },
        cwd: tempDir,
        fetch: async () => noLocalCopy(),
        attachmentFetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('cur'))
                controller.enqueue(new TextEncoder().encode('rent'))
                controller.close()
              },
            }),
            { headers: { 'content-length': '7', 'content-type': 'text/markdown' } },
          ),
      })

    const first = await download()
    expect(first.exitCode).toBe(0)
    expect(first.requests.at(-1)?.url).toBe(
      'https://server.example.test/control/api/workfile/12/345.md',
    )
    expect(readFileSync(target, 'utf8')).toBe('current')

    const second = await download()
    expect(second.exitCode).toBe(1)
    expect(second.stderr).toContain('输出文件已存在')
    expect(second.requests).toEqual([])
    expect(readFileSync(target, 'utf8')).toBe('current')
  })

  it('creates a missing output directory before writing the download', async () => {
    const target = join(tempDir, 'nested', 'deep', 'latest.md')
    const result = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/12/345.md', '--output', target],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () => noLocalCopy(),
      attachmentFetch: async () => relayedResponse('current', 'text/markdown'),
    })

    expect(result.exitCode).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe('current')
  })

  it('removes a partial download when the live stream is interrupted', async () => {
    mkdirSync(tempDir, { recursive: true })
    const target = join(tempDir, 'partial.bin')
    const result = await runCli({
      argv: ['workfile', 'download', '--ref', 'mention://workfile/12/345.bin', '--output', target],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: tempDir,
      fetch: async () => noLocalCopy(),
      attachmentFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]))
              controller.close()
            },
          }),
          { headers: { 'content-length': '4' } },
        ),
    })

    expect(result.exitCode).toBe(1)
    expect(statSync(target, { throwIfNoEntry: false })).toBeUndefined()
    expect(readdirSync(tempDir)).toEqual([])
  })
})

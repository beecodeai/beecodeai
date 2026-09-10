import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ATTACHMENT_MAX_BYTES } from '../../src/attachment-limits'
import { SessionAttachmentMaterializer } from '../../src/session-manager/attachment-materializer'

function downloaded(value: string, contentLength?: number) {
  const bytes = new TextEncoder().encode(value)
  return {
    body: new Blob([bytes]).stream(),
    contentLength: contentLength ?? bytes.length,
    mediaType: 'text/plain',
    filename: 'file',
  }
}

const roots: string[] = []
async function root() {
  const tempBase = join(process.cwd(), 'tmp')
  await mkdir(tempBase, { recursive: true })
  const value = await mkdtemp(join(tempBase, 'event-attachments-'))
  roots.push(value)
  return value
}

afterEach(async () =>
  Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
)

describe('SessionAttachmentMaterializer', () => {
  it('publishes Task-level files and keeps another success when one attachment is truncated', async () => {
    const base = await root()
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async (_taskId, ref) =>
        ref.endsWith('/bad') ? downloaded('short', 20) : downloaded('complete'),
    })

    await expect(
      materializer.materialize(335153, [
        'mention://attachment/20260813/good',
        'mention://attachment/20260813/bad',
      ]),
    ).resolves.toEqual([
      {
        ref: 'mention://attachment/20260813/good',
        path: join(base, 'tasks', '335153', 'uploads', '20260813', 'good'),
      },
      { ref: 'mention://attachment/20260813/bad', error: '下载内容校验失败' },
    ])
    expect(
      await readFile(join(base, 'tasks', '335153', 'uploads', '20260813', 'good'), 'utf8'),
    ).toBe('complete')
    await expect(
      lstat(join(base, 'tasks', '335153', 'uploads', '20260813', 'bad')),
    ).rejects.toThrow()
    expect(await readdir(join(base, 'tasks', '335153', '.attachment-staging'))).toEqual([])
  })

  it('reuses existing bytes but reads authoritative attachment metadata from Server', async () => {
    const base = await root()
    const target = join(base, 'tasks', '335153', 'uploads', 'date')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'file'), 'existing')
    const download = vi.fn(async () => ({
      ...downloaded('replacement'),
      isTemporaryCredential: true,
    }))
    const materializer = new SessionAttachmentMaterializer({ root: base, download })

    await expect(
      materializer.materialize(335153, ['mention://attachment/date/file']),
    ).resolves.toEqual([
      {
        ref: 'mention://attachment/date/file',
        path: join(target, 'file'),
        isTemporaryCredential: true,
      },
    ])
    expect(download).toHaveBeenCalledOnce()
    expect(await readFile(join(target, 'file'), 'utf8')).toBe('existing')
  })

  it('shares one in-flight download between Sessions for the same Task and ref', async () => {
    const base = await root()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const download = vi.fn(async () => {
      await pending
      return downloaded('shared')
    })
    const materializer = new SessionAttachmentMaterializer({ root: base, download })

    const first = materializer.materialize(335153, ['mention://attachment/date/file'])
    const second = materializer.materialize(335153, ['mention://attachment/date/file'])
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    release()

    const expected = [
      {
        ref: 'mention://attachment/date/file',
        path: join(base, 'tasks', '335153', 'uploads', 'date', 'file'),
      },
    ]
    await expect(first).resolves.toEqual(expected)
    await expect(second).resolves.toEqual(expected)
  })

  it('keeps the shared download alive when one waiter is cancelled', async () => {
    const base = await root()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const download = vi.fn(async () => {
      await pending
      return downloaded('shared')
    })
    const materializer = new SessionAttachmentMaterializer({ root: base, download })
    const cancelled = new AbortController()

    const first = materializer.materialize(
      335153,
      ['mention://attachment/date/file'],
      cancelled.signal,
    )
    const second = materializer.materialize(335153, ['mention://attachment/date/file'])
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    cancelled.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    release()
    await expect(second).resolves.toMatchObject([{ path: expect.stringContaining('/date/file') }])
  })

  it('aborts the source and removes staging when the final waiter is cancelled', async () => {
    const base = await root()
    let sourceSignal!: AbortSignal
    const download = vi.fn(async (_taskId: number, _ref: string, signal: AbortSignal) => {
      sourceSignal = signal
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]))
          },
        }),
        mediaType: 'application/octet-stream',
        filename: 'file',
      }
    })
    const materializer = new SessionAttachmentMaterializer({ root: base, download })
    const abort = new AbortController()

    const result = materializer.materialize(
      335153,
      ['mention://attachment/date/file'],
      abort.signal,
    )
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce())
    abort.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(sourceSignal.aborted).toBe(true))
    await vi.waitFor(async () => {
      expect(await readdir(join(base, 'tasks', '335153', '.attachment-staging'))).toEqual([])
    })
  })

  it('accepts exactly 25 MiB and rejects the next streamed byte without a target or half-file', async () => {
    const base = await root()
    const exact = new Uint8Array(ATTACHMENT_MAX_BYTES)
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async (_taskId, ref) => ({
        body: new Blob([
          ref.endsWith('/exact') ? exact : new Uint8Array(ATTACHMENT_MAX_BYTES + 1),
        ]).stream(),
        mediaType: 'application/octet-stream',
        filename: 'file',
      }),
    })

    await expect(
      materializer.materialize(335153, [
        'mention://attachment/date/exact',
        'mention://attachment/date/over',
      ]),
    ).resolves.toEqual([
      {
        ref: 'mention://attachment/date/exact',
        path: join(base, 'tasks', '335153', 'uploads', 'date', 'exact'),
      },
      { ref: 'mention://attachment/date/over', error: '超过 25 MiB 上限' },
    ])
    expect((await lstat(join(base, 'tasks', '335153', 'uploads', 'date', 'exact'))).size).toBe(
      ATTACHMENT_MAX_BYTES,
    )
    await expect(lstat(join(base, 'tasks', '335153', 'uploads', 'date', 'over'))).rejects.toThrow()
    expect(await readdir(join(base, 'tasks', '335153', '.attachment-staging'))).toEqual([])
  })

  it('preserves bytes from a source that emits immediately while applying the stream limit', async () => {
    const base = await root()
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => ({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('first'))
            controller.enqueue(new TextEncoder().encode('second'))
            controller.close()
          },
        }),
        mediaType: 'text/plain',
        filename: 'file',
      }),
    })

    const destination = join(base, 'tasks', '335153', 'uploads', 'date', 'file')
    await expect(
      materializer.materialize(335153, ['mention://attachment/date/file']),
    ).resolves.toEqual([{ ref: 'mention://attachment/date/file', path: destination }])
    await expect(readFile(destination, 'utf8')).resolves.toBe('firstsecond')
  })

  it('rejects an oversized declared length before consuming the response body', async () => {
    const base = await root()
    const pull = vi.fn()
    const cancel = vi.fn()
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => ({
        body: new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 }),
        contentLength: ATTACHMENT_MAX_BYTES + 1,
        mediaType: 'application/octet-stream',
        filename: 'file',
      }),
    })

    await expect(
      materializer.materialize(335153, ['mention://attachment/date/file']),
    ).resolves.toEqual([{ ref: 'mention://attachment/date/file', error: '超过 25 MiB 上限' }])
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('does not retry after the 90 second materialization timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const base = await root()
      const download = vi.fn(
        async (_taskId: number, _ref: string, signal: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )
      const materializer = new SessionAttachmentMaterializer({ root: base, download })

      const result = materializer.materialize(335153, ['mention://attachment/date/file'])
      while (download.mock.calls.length === 0) await new Promise(setImmediate)
      await vi.advanceTimersByTimeAsync(90_000)

      await expect(result).resolves.toEqual([
        { ref: 'mention://attachment/date/file', error: '下载超时' },
      ])
      expect(download).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  }, 10_000)

  it('retries an interrupted response stream and replaces the partial staging file', async () => {
    const base = await root()
    const download = vi
      .fn()
      .mockResolvedValueOnce({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'))
          },
          pull(controller) {
            controller.error(new Error('connection reset'))
          },
        }),
        mediaType: 'text/plain',
        filename: 'file',
      })
      .mockResolvedValueOnce(downloaded('complete'))
    const materializer = new SessionAttachmentMaterializer({ root: base, download })

    await expect(
      materializer.materialize(335153, ['mention://attachment/date/file']),
    ).resolves.toEqual([
      {
        ref: 'mention://attachment/date/file',
        path: join(base, 'tasks', '335153', 'uploads', 'date', 'file'),
      },
    ])
    expect(download).toHaveBeenCalledTimes(2)
    expect(await readFile(join(base, 'tasks', '335153', 'uploads', 'date', 'file'), 'utf8')).toBe(
      'complete',
    )
  })

  it('fails closed when the destination path crosses a symlink', async () => {
    const base = await root()
    const outside = await root()
    await mkdir(join(base, 'tasks', '335153', 'uploads'), { recursive: true })
    await symlink(outside, join(base, 'tasks', '335153', 'uploads', 'date'))
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => downloaded('secret'),
    })

    await expect(
      materializer.materialize(335153, ['mention://attachment/date/file']),
    ).rejects.toThrow('Attachment destination is not a directory')
    await expect(lstat(join(outside, 'file'))).rejects.toThrow()
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid Task ID %s before download',
    async (taskId) => {
      const base = await root()
      const download = vi.fn()
      const materializer = new SessionAttachmentMaterializer({ root: base, download })
      await expect(
        materializer.materialize(taskId, ['mention://attachment/date/file']),
      ).rejects.toThrow('Invalid Task ID')
      expect(download).not.toHaveBeenCalled()
      expect(await readdir(base)).toEqual([])
    },
  )
})

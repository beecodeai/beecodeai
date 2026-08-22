import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionAttachmentMaterializer } from '../../src/session-manager/attachment-materializer'

const roots: string[] = []
async function root() {
  const value = await mkdtemp(join(tmpdir(), 'event-attachments-'))
  roots.push(value)
  return value
}
afterEach(async () =>
  Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
)

describe('SessionAttachmentMaterializer', () => {
  it.each([
    '',
    '.',
    '..',
    '../other',
    '/absolute',
    'nested/session',
    'nested\\session',
    'mixed/\\path',
    'nul\0id',
  ])(
    'rejects non-canonical Session ID %j before download or directory creation',
    async (sessionId) => {
      const base = await root()
      const download = vi.fn()
      const materializer = new SessionAttachmentMaterializer({ root: base, download })

      await expect(
        materializer.materialize(sessionId, ['attachment://20260813/a.txt']),
      ).rejects.toThrow('Invalid Session ID')
      expect(download).not.toHaveBeenCalled()
      expect(await readdir(base)).toEqual([])
    },
  )

  it('downloads all references to a session-isolated staging area before publishing', async () => {
    const base = await root()
    const download = vi.fn(async (_session: string, ref: string) => ({
      bytes: Buffer.from(ref),
      contentLength: Buffer.byteLength(ref),
      mediaType: 'text/plain',
      filename: ref.split('/').at(-1)!,
    }))
    const materializer = new SessionAttachmentMaterializer({ root: base, download })

    await expect(
      materializer.materialize(335153, [
        'attachment://20260813/a.txt',
        'attachment://20260813/b.txt',
      ]),
    ).resolves.toEqual([
      {
        ref: 'attachment://20260813/a.txt',
        path: join(base, String(335153), 'uploads', '20260813', 'a.txt'),
      },
      {
        ref: 'attachment://20260813/b.txt',
        path: join(base, String(335153), 'uploads', '20260813', 'b.txt'),
      },
    ])
    expect(await readFile(join(base, String(335153), 'uploads', '20260813', 'a.txt'), 'utf8')).toBe(
      'attachment://20260813/a.txt',
    )
    expect(download).toHaveBeenCalledTimes(2)
  })

  it.each([
    'attachment:///absolute',
    'attachment://../escape',
    'attachment://date/../escape',
    'attachment://date\\escape',
    'attachment://date//empty',
    'attachment://date/%2e%2e/escape',
  ])('rejects non-canonical attachment ref %s before download', async (ref) => {
    const download = vi.fn()
    const materializer = new SessionAttachmentMaterializer({ root: await root(), download })
    await expect(materializer.materialize(335153, [ref])).rejects.toThrow('Invalid attachment ref')
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps successful attachments when another download is truncated', async () => {
    const base = await root()
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async (_session, ref) => ({
        bytes: Buffer.from(ref.endsWith('bad') ? 'short' : 'complete'),
        contentLength: ref.endsWith('bad') ? 20 : 8,
        mediaType: 'text/plain',
        filename: ref.split('/').at(-1)!,
      }),
    })
    await expect(
      materializer.materialize(335153, ['attachment://date/good', 'attachment://date/bad']),
    ).resolves.toEqual([
      {
        ref: 'attachment://date/good',
        path: join(base, String(335153), 'uploads', 'date', 'good'),
      },
      { ref: 'attachment://date/bad', error: '下载内容校验失败' },
    ])
    expect(await readFile(join(base, String(335153), 'uploads', 'date', 'good'), 'utf8')).toBe(
      'complete',
    )
    await expect(lstat(join(base, String(335153), 'uploads', 'date', 'bad'))).rejects.toThrow()
  })

  it('fails closed when the canonical destination escapes through a symlink', async () => {
    const base = await root()
    const outside = await root()
    await mkdir(join(base, String(335153), 'uploads'), { recursive: true })
    await symlink(outside, join(base, String(335153), 'uploads', 'date'))
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => ({
        bytes: Buffer.from('secret'),
        contentLength: 6,
        mediaType: 'text/plain',
        filename: 'file',
      }),
    })
    await expect(materializer.materialize(335153, ['attachment://date/file'])).rejects.toThrow(
      'Attachment destination is not a directory',
    )
    await expect(lstat(join(outside, 'file'))).rejects.toThrow()
  })

  it('reuses only byte-identical immutable files and reports conflicts', async () => {
    const base = await root()
    const target = join(base, String(335153), 'uploads', 'date')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'file'), 'old')
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => ({
        bytes: Buffer.from('new'),
        contentLength: 3,
        mediaType: 'text/plain',
        filename: 'file',
      }),
    })
    await expect(materializer.materialize(335153, ['attachment://date/file'])).resolves.toEqual([
      { ref: 'attachment://date/file', error: '本地内容冲突' },
    ])
    expect(await readFile(join(target, 'file'), 'utf8')).toBe('old')
  })

  it('rejects a byte-identical leaf symlink that escapes the uploads root', async () => {
    const base = await root()
    const outside = await root()
    await mkdir(join(base, String(335153), 'uploads', 'date'), { recursive: true })
    await writeFile(join(outside, 'file'), 'same')
    await symlink(join(outside, 'file'), join(base, String(335153), 'uploads', 'date', 'file'))
    const materializer = new SessionAttachmentMaterializer({
      root: base,
      download: async () => ({
        bytes: Buffer.from('same'),
        contentLength: 4,
        mediaType: 'text/plain',
        filename: 'file',
      }),
    })
    await expect(materializer.materialize(335153, ['attachment://date/file'])).rejects.toThrow(
      'Attachment destination is not a regular file',
    )
    expect(await readFile(join(outside, 'file'), 'utf8')).toBe('same')
  })
})

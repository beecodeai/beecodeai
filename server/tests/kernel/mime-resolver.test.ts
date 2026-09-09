import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveFileContentType } from '../../src/mime-resolver.js'

const tempDirs: string[] = []

async function fixture(bytes: string | Uint8Array): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'beecodeai-mime-'))
  tempDirs.push(dir)
  const path = join(dir, 'content')
  await writeFile(path, bytes)
  return path
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('resolveFileContentType', () => {
  it.each([
    ['file.tsv', 'text/tab-separated-values; charset=utf-8'],
    ['file.csv', 'text/csv; charset=utf-8'],
    ['file.ts', 'text/javascript; charset=utf-8'],
    ['file.py', 'text/x-python; charset=utf-8'],
    ['file.png', 'image/png'],
    ['file.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ])('resolves known extension %s', async (filename, expected) => {
    await expect(resolveFileContentType(filename, '/does/not/need/to/exist')).resolves.toBe(
      expected,
    )
  })

  it.each(['file.unknown', 'unknownfile', `${'x'.repeat(80)}.unknown`])(
    'treats unknown text %s as text/plain',
    async (filename) => {
      const path = await fixture('hello\n世界')
      await expect(resolveFileContentType(filename, path)).resolves.toBe('text/plain')
    },
  )

  it('treats unknown content containing a null byte as binary', async () => {
    const path = await fixture(new Uint8Array([0x48, 0x00, 0x69]))
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe(
      'application/octet-stream',
    )
  })

  it('scans beyond the first chunk before classifying unknown content', async () => {
    const bytes = Buffer.alloc(64 * 1024 + 1, 0x61)
    bytes[bytes.length - 1] = 0
    const path = await fixture(bytes)
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe(
      'application/octet-stream',
    )
  })
})

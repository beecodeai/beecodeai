import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveFileContentType,
  resolveKnownContentType,
  resolveSampleContentType,
} from '../../src/mime-resolver.js'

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
  ])('resolves known extension %s without reading the file', async (filename, expected) => {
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

  it('keeps text/plain when the only null byte sits beyond the 8000-byte probe window', async () => {
    const bytes = Buffer.alloc(64 * 1024, 0x61)
    bytes[7999] = 0x61
    bytes[8000] = 0
    const path = await fixture(bytes)
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe('text/plain')
  })

  it('treats a null byte on the final probe byte as binary', async () => {
    const bytes = Buffer.alloc(8000, 0x61)
    bytes[7999] = 0
    const path = await fixture(bytes)
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe(
      'application/octet-stream',
    )
  })

  it('treats a short unknown file without null bytes as text/plain', async () => {
    const path = await fixture('tiny')
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe('text/plain')
  })
})

describe('resolveKnownContentType', () => {
  it('returns undefined for unknown extensions instead of guessing', () => {
    expect(resolveKnownContentType('noext')).toBeUndefined()
    expect(resolveKnownContentType('file.definitely-unknown')).toBeUndefined()
  })

  it('never lets a bin-normalised storage extension shadow the original filename', () => {
    // 存储扩展名被规范化为 bin 的文件，仍按原始 filename 判定
    expect(resolveKnownContentType('README')).toBeUndefined()
  })
})

describe('resolveSampleContentType', () => {
  it('derives from the sample without touching the filesystem', () => {
    expect(resolveSampleContentType('file.unknown', new Uint8Array([1, 2, 3]))).toBe('text/plain')
    expect(resolveSampleContentType('file.unknown', new Uint8Array([1, 0, 3]))).toBe(
      'application/octet-stream',
    )
  })

  it('still prefers the extension layers over the sample', () => {
    expect(resolveSampleContentType('file.tsv', new Uint8Array(0))).toBe(
      'text/tab-separated-values; charset=utf-8',
    )
  })
})

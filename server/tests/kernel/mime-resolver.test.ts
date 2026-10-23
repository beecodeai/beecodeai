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

/** 1x1 透明 PNG（magic number 可被 file-type 识别）。 */
const PNG_SAMPLE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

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

  it.each(['deploy', 'run', 'install', 'Dockerfile', 'Makefile'])(
    'does not treat extensionless name %s as an extension',
    async (filename) => {
      const path = await fixture('#!/bin/sh\necho hello\n')
      expect(resolveKnownContentType(filename)).toBeUndefined()
      await expect(resolveFileContentType(filename, path)).resolves.toBe('text/plain')
    },
  )

  it.each([
    ['file.jsonl', 'application/x-ndjson; charset=utf-8'],
    ['file.ndjson', 'application/x-ndjson; charset=utf-8'],
    ['file.go', 'text/x-go; charset=utf-8'],
    ['file.kt', 'text/x-kotlin; charset=utf-8'],
    ['file.kts', 'text/x-kotlin; charset=utf-8'],
    ['file.swift', 'text/x-swift; charset=utf-8'],
    ['file.rb', 'text/x-ruby; charset=utf-8'],
    ['file.env', 'text/x-dotenv; charset=utf-8'],
    ['file.diff', 'text/x-diff; charset=utf-8'],
    ['file.patch', 'text/x-patch; charset=utf-8'],
    ['file.rs', 'text/x-rust; charset=utf-8'],
    ['file.bat', 'text/plain; charset=utf-8'],
    ['file.dart', 'text/plain; charset=utf-8'],
    ['file.pl', 'text/plain; charset=utf-8'],
    ['file.pm', 'text/plain; charset=utf-8'],
    ['file.tex', 'text/plain; charset=utf-8'],
    ['file.tcl', 'text/plain; charset=utf-8'],
    ['file.scm', 'text/plain; charset=utf-8'],
    ['file.dtd', 'text/plain; charset=utf-8'],
    ['file.srt', 'text/plain; charset=utf-8'],
  ])('resolves expanded extension %s from the override table', (filename, expected) => {
    expect(resolveKnownContentType(filename)).toBe(expected)
  })

  it('keeps C headers and Windows binaries on their standard types', () => {
    expect(resolveKnownContentType('main.h')).toBe('text/x-c; charset=utf-8')
    expect(resolveKnownContentType('setup.exe')).toBe('application/x-msdos-program')
  })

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

  it('recognises an extensionless PNG by its magic number', async () => {
    const path = await fixture(PNG_SAMPLE)
    await expect(resolveFileContentType('file.unknown', path)).resolves.toBe('image/png')
  })
})

describe('resolveKnownContentType', () => {
  it('returns undefined for unknown extensions instead of guessing', () => {
    expect(resolveKnownContentType('noext')).toBeUndefined()
    expect(resolveKnownContentType('file.definitely-unknown')).toBeUndefined()
    // deployment 脚本的名字在 mime-types 里恰好是别的格式的扩展名，不能被当成扩展名
    expect(resolveKnownContentType('deploy')).toBeUndefined()
    expect(resolveKnownContentType('run')).toBeUndefined()
    expect(resolveKnownContentType('install')).toBeUndefined()
  })

  it('keeps dotfile extensions working', () => {
    expect(resolveKnownContentType('.env')).toBe('text/x-dotenv; charset=utf-8')
    expect(resolveKnownContentType('.env.local')).toBeUndefined()
  })

  it('never lets a bin-normalised storage extension shadow the original filename', () => {
    // 存储扩展名被规范化为 bin 的文件，仍按原始 filename 判定
    expect(resolveKnownContentType('README')).toBeUndefined()
  })
})

describe('resolveSampleContentType', () => {
  it('derives from the sample without touching the filesystem', async () => {
    await expect(resolveSampleContentType('file.unknown', new Uint8Array([1, 2, 3]))).resolves.toBe(
      'text/plain',
    )
    await expect(resolveSampleContentType('file.unknown', new Uint8Array([1, 0, 3]))).resolves.toBe(
      'application/octet-stream',
    )
  })

  it('recognises magic-number media types for extensionless content', async () => {
    await expect(resolveSampleContentType('file.unknown', PNG_SAMPLE)).resolves.toBe('image/png')
  })

  it('treats an empty unknown sample as binary', async () => {
    await expect(resolveSampleContentType('file.unknown', new Uint8Array(0))).resolves.toBe(
      'application/octet-stream',
    )
  })

  it('still prefers the extension layers over the sample', async () => {
    await expect(resolveSampleContentType('file.tsv', new Uint8Array(0))).resolves.toBe(
      'text/tab-separated-values; charset=utf-8',
    )
  })
})

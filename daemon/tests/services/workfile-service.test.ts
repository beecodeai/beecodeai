import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openCurrentWorkfile, WorkfileService } from '../../src/services/workfile-service'

const root = resolve('tmp', 'workfile-service-test')

afterEach(() => rmSync(root, { recursive: true, force: true }))

function service(workdir: string): WorkfileService {
  return new WorkfileService(async (sessionId) => {
    expect(sessionId).toBe(41)
    return workdir
  })
}

describe('WorkfileService', () => {
  it('canonicalizes a regular file inside the Session execution workdir', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'reports', 'Result.MD')
    mkdirSync(join(workdir, 'reports'), { recursive: true })
    writeFileSync(path, 'first')

    await expect(service(workdir).validate(41, path)).resolves.toEqual({
      canonicalPath: path,
      filename: 'Result.MD',
    })
  })

  it('returns raw bytes without MIME judgment for any filename', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'report.md')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(path, '# report')

    const opened = await service(workdir).open(path)
    expect(opened.sizeBytes).toBe(8)
    expect(opened).not.toHaveProperty('mediaType')
  })

  it('rejects missing files, directories, and real paths outside the workdir', async () => {
    const workdir = join(root, 'workdir')
    const outside = join(root, 'outside.txt')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(workdir, 'escape.txt'))

    await expect(service(workdir).validate(41, join(workdir, 'missing.txt'))).rejects.toMatchObject(
      {
        code: 'WorkfileUnavailable',
      },
    )
    await expect(service(workdir).validate(41, workdir)).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    await expect(service(workdir).validate(41, join(workdir, 'escape.txt'))).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
  })

  it('opens the current bytes on every read and stops following a replaced symlink', async () => {
    const workdir = join(root, 'workdir')
    const canonicalPath = join(workdir, 'live.txt')
    const outside = join(root, 'outside.txt')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(canonicalPath, 'one')
    writeFileSync(outside, 'outside')
    const workfiles = service(workdir)

    const first = await workfiles.open(canonicalPath)
    expect(await new Response(first.stream).text()).toBe('one')

    writeFileSync(canonicalPath, 'two')
    const second = await workfiles.open(canonicalPath)
    expect(await new Response(second.stream).text()).toBe('two')

    rmSync(canonicalPath)
    symlinkSync(outside, canonicalPath)
    await expect(workfiles.open(canonicalPath)).rejects.toMatchObject({
      code: 'WorkfileUnavailable',
    })
  })

  it('opens the validated current file for callers that copy it', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'copy.txt')
    const outside = join(root, 'outside.txt')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(path, 'bytes')
    writeFileSync(outside, 'outside')

    const opened = await openCurrentWorkfile(path)
    try {
      expect(opened.sizeBytes).toBe(5)
      expect(await opened.handle.readFile('utf8')).toBe('bytes')
    } finally {
      await opened.handle.close()
    }

    await expect(openCurrentWorkfile(join(workdir, 'missing.txt'))).rejects.toMatchObject({
      code: 'WorkfileUnavailable',
    })
    await expect(openCurrentWorkfile(workdir)).rejects.toMatchObject({
      code: 'WorkfileUnavailable',
    })

    rmSync(path)
    symlinkSync(outside, path)
    await expect(openCurrentWorkfile(path)).rejects.toMatchObject({
      code: 'WorkfileUnavailable',
    })
  })

  it('reads a byte window with a true size and clamps end to the current size', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'clip.bin')
    mkdirSync(workdir, { recursive: true })
    const bytes = new Uint8Array(Array.from({ length: 1000 }, (_, index) => index % 256))
    writeFileSync(path, bytes)
    const workfiles = service(workdir)

    const windowed = await workfiles.open(path, { start: 100, end: 199 })
    expect(windowed).toMatchObject({
      sizeBytes: 100,
      range: { start: 100, end: 199, total: 1000 },
      acceptRanges: true,
    })
    expect(new Uint8Array(await new Response(windowed.stream).arrayBuffer())).toEqual(
      bytes.subarray(100, 200),
    )

    // end 超过 EOF：clamp 到 size-1，sizeBytes 与真实字节一致（守住 Bun Blob .size 陷阱）
    const clamped = await workfiles.open(path, { start: 900, end: 5000 })
    expect(clamped).toMatchObject({
      sizeBytes: 100,
      range: { start: 900, end: 999, total: 1000 },
    })
    expect(new Uint8Array(await new Response(clamped.stream).arrayBuffer())).toEqual(
      bytes.subarray(900, 1000),
    )

    // start 已超出当前 size：窗口不可满足 -> 整段 200，不带 range
    const unsatisfiable = await workfiles.open(path, { start: 1000, end: 2000 })
    expect(unsatisfiable.range).toBeUndefined()
    expect(unsatisfiable.sizeBytes).toBe(1000)
    expect(unsatisfiable.acceptRanges).toBe(true)
    expect(new Uint8Array(await new Response(unsatisfiable.stream).arrayBuffer())).toEqual(bytes)
  })

  it('treats an empty file window as an unsatisfiable whole-file read', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'empty.bin')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(path, '')
    const opened = await service(workdir).open(path, { start: 0, end: 0 })
    expect(opened.range).toBeUndefined()
    expect(opened.sizeBytes).toBe(0)
    expect(opened.acceptRanges).toBe(true)
  })
})

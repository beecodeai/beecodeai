import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkfileService } from '../../src/services/workfile-service'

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

  it('reports MIME type from the filename extension instead of the canonical path', async () => {
    const workdir = join(root, 'workdir')
    const path = join(workdir, 'report.md')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(path, '# report')

    const opened = await service(workdir).open(path)
    expect(opened.mediaType).toMatch(/^text\/markdown(?:; charset=utf-8)?$/)
    expect(opened.sizeBytes).toBe(8)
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
})

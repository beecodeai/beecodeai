import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type FileHandle, open as realOpen } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { RpcError } from '../../src/errors'
import { taskFilesDir } from '../../src/services/task-paths'
import { WorkfileUploadService } from '../../src/services/workfile-upload-service'

const capacityOk = { read: async () => ({ availableBytes: 10 * 1024 * 1024 * 1024 }) }

let root = ''
let previousDir: string | undefined

beforeAll(() => {
  previousDir = process.env.BEECODEAI_DIR
  root = mkdtempSync(join(tmpdir(), 'workfile-upload-'))
  process.env.BEECODEAI_DIR = root
})

afterAll(() => {
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(join(root, 'tasks'), { recursive: true, force: true })
})

function service(options: ConstructorParameters<typeof WorkfileUploadService>[0] = {}) {
  return new WorkfileUploadService({ capacity: capacityOk, ...options })
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

async function read(path: string): Promise<string> {
  return readFileSync(path, 'utf8')
}

describe('WorkfileUploadService', () => {
  it('creates the final file inside tasks/<taskId>/files and rejects a duplicate name', async () => {
    const upload = service()
    const { canonicalPath } = await upload.start(42, 'db-backup.tar.gz', 1024)
    expect(canonicalPath.startsWith(taskFilesDir(42))).toBe(true)
    expect(canonicalPath).toBe(join(taskFilesDir(42), 'db-backup.tar.gz'))
    expect(readFileSync(canonicalPath).length).toBe(0)

    await expect(upload.start(42, 'db-backup.tar.gz', 1024)).rejects.toMatchObject({
      code: 'UploadNameConflict',
    })
  })

  it('rejects unsafe names and non-positive sizes', async () => {
    const upload = service()
    await expect(upload.start(42, '../escape', 1)).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    await expect(upload.start(42, 'ok.txt', 0)).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('returns InsufficientStorage before creating anything when the disk is too small', async () => {
    const upload = service({ capacity: { read: async () => ({ availableBytes: 10 }) } })
    await expect(upload.start(42, 'big.bin', 1024)).rejects.toMatchObject({
      code: 'InsufficientStorage',
    })
    await expect(
      upload.chunk(42, join(taskFilesDir(42), 'big.bin'), 0, bytes('a')),
    ).rejects.toMatchObject({ code: 'ObjectNotFound' })
  })

  it('appends by offset, truncates stale tail, and returns fsynced receivedBytes', async () => {
    let syncs = 0
    const openFile = (async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args)
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync')
            return async () => {
              syncs += 1
              await target.sync()
            }
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as FileHandle
    }) as typeof realOpen
    const upload = service({ openFile })
    const { canonicalPath } = await upload.start(42, 'data.bin', 100)
    // start 会 fsync 一次空文件；这里只数分片的 fsync。
    syncs = 0
    expect(await upload.chunk(42, canonicalPath, 0, bytes('abc'))).toEqual({ receivedBytes: 3 })
    expect(await upload.chunk(42, canonicalPath, 3, bytes('def'))).toEqual({ receivedBytes: 6 })
    expect(await read(canonicalPath)).toBe('abcdef')
    // 重传同一 offset：先截断再写，结果幂等
    expect(await upload.chunk(42, canonicalPath, 2, bytes('XY'))).toEqual({ receivedBytes: 4 })
    expect(await read(canonicalPath)).toBe('abXY')
    expect(syncs).toBe(3)
  })

  it('returns UploadOffsetMismatch with receivedBytes when offset is beyond the file', async () => {
    const upload = service()
    const { canonicalPath } = await upload.start(42, 'data.bin', 100)
    await upload.chunk(42, canonicalPath, 0, bytes('abc'))
    await expect(upload.chunk(42, canonicalPath, 9, bytes('x'))).rejects.toMatchObject({
      code: 'UploadOffsetMismatch',
      data: { receivedBytes: 3 },
    })
  })

  it('rejects empty chunks and paths outside the task directory', async () => {
    const upload = service()
    const { canonicalPath } = await upload.start(42, 'data.bin', 100)
    await expect(upload.chunk(42, canonicalPath, 0, new Uint8Array())).rejects.toMatchObject({
      code: 'InvalidParams',
    })

    const outside = join(root, 'outside.bin')
    writeFileSync(outside, 'x')
    await expect(upload.chunk(42, outside, 0, bytes('x'))).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('maps write failures to InsufficientStorage / StorageWriteFailed and truncates back', async () => {
    const failing = (code: string) =>
      (async () =>
        ({
          stat: async () => ({ isFile: () => true, size: 3 }),
          truncate: async () => undefined,
          write: async () => {
            const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException
            error.code = code
            throw error
          },
          sync: async () => undefined,
          close: async () => undefined,
        }) as unknown as FileHandle) as typeof realOpen

    const upload = service()
    const { canonicalPath } = await upload.start(42, 'full.bin', 100)

    await expect(
      service({ openFile: failing('ENOSPC') }).chunk(42, canonicalPath, 0, bytes('abc')),
    ).rejects.toMatchObject({ code: 'InsufficientStorage' })

    const eio = await service({ openFile: failing('EIO') })
      .chunk(42, canonicalPath, 0, bytes('abc'))
      .catch((error: unknown) => error as RpcError)
    expect(eio).toMatchObject({ code: 'StorageWriteFailed' })
    expect((eio.data as { cause?: string }).cause).toContain('EIO')
  })

  it('serializes writes to the same path', async () => {
    let active = 0
    let maxActive = 0
    const slow = (async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args)
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'write')
            return async (...writeArgs: Parameters<FileHandle['write']>) => {
              active += 1
              maxActive = Math.max(maxActive, active)
              await new Promise((resolve) => setTimeout(resolve, 20))
              try {
                return await target.write(...writeArgs)
              } finally {
                active -= 1
              }
            }
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }) as FileHandle
    }) as typeof realOpen
    const upload = service({ openFile: slow })
    const { canonicalPath } = await upload.start(42, 'serial.bin', 100)
    await Promise.all([
      upload.chunk(42, canonicalPath, 0, bytes('aaaa')),
      upload.chunk(42, canonicalPath, 4, bytes('bbbb')),
    ])
    expect(maxActive).toBe(1)
    expect(await read(canonicalPath)).toBe('aaaabbbb')
  })

  it('cancel deletes the file, is idempotent, and refuses paths outside the task dir', async () => {
    const upload = service()
    const { canonicalPath } = await upload.start(42, 'cancel.bin', 100)
    expect(await upload.cancel(42, canonicalPath)).toEqual({ deleted: true })
    expect(existsSync(canonicalPath)).toBe(false)
    expect(await upload.cancel(42, canonicalPath)).toEqual({ deleted: true })

    const outside = join(root, 'outside-cancel.bin')
    writeFileSync(outside, 'x')
    await expect(upload.cancel(42, outside)).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})

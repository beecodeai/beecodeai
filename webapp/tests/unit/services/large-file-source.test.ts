import { beforeEach, describe, expect, it, vi } from 'vitest'
import { contentUriSource, fileSource, normalizeSharedSize } from '@/services/large-file-source'

const readShareChunk = vi.hoisted(() => vi.fn())
const closeShareStream = vi.hoisted(() => vi.fn())

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({ readShareChunk, closeShareStream }),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('normalizeSharedSize', () => {
  it('缺失或 -1 视为未知，0 保留', () => {
    expect(normalizeSharedSize(null)).toBeNull()
    expect(normalizeSharedSize(undefined)).toBeNull()
    expect(normalizeSharedSize(-1)).toBeNull()
    expect(normalizeSharedSize(0)).toBe(0)
    expect(normalizeSharedSize(1024)).toBe(1024)
  })
})

describe('fileSource', () => {
  it('按 offset 读指定长度', async () => {
    const file = new File([new Uint8Array([1, 2, 3, 4, 5])], 'a.bin')
    const source = fileSource(file)
    expect(source.size).toBe(5)
    expect([...((await source.read(1, 3)) as Uint8Array)]).toEqual([2, 3, 4])
  })
})

describe('contentUriSource', () => {
  it('按 offset 调原生分片读取并解码 base64', async () => {
    const calls: Array<{ uri: string; offset: number; length: number }> = []
    readShareChunk.mockImplementation(async (options) => {
      calls.push(options)
      return { data: btoa(String.fromCharCode(1, 2, 3)) }
    })
    const source = contentUriSource({ uri: 'content://y', name: 'y.bin', size: 6 })
    expect([...(await source.read(0, 3))]).toEqual([1, 2, 3])
    expect(calls[0]).toEqual({ uri: 'content://y', offset: 0, length: 3 })
  })

  it('空串表示读完，返回空数组', async () => {
    readShareChunk.mockResolvedValue({ data: '' })
    const source = contentUriSource({ uri: 'content://z', name: 'z.bin', size: 0 })
    expect((await source.read(0, 3)).length).toBe(0)
  })

  it('close 关闭原生流且幂等', async () => {
    closeShareStream.mockResolvedValue(undefined)
    const source = contentUriSource({ uri: 'content://w', name: 'w.bin', size: 3 })
    source.close()
    source.close()
    expect(closeShareStream).toHaveBeenCalledTimes(1)
    expect(closeShareStream).toHaveBeenCalledWith({ uri: 'content://w' })
  })
})

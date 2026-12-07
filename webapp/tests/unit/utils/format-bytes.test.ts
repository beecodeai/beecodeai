import { describe, expect, it } from 'vitest'
import { formatBps, formatBytes } from '@/utils/format-bytes.js'

const KiB = 1024
const MiB = 1024 * KiB
const GiB = 1024 * MiB

describe('formatBytes', () => {
  it('小于 1 KiB 给精确字节', () => {
    expect(formatBytes(1)).toBe('1 B')
    expect(formatBytes(512)).toBe('512 B')
  })

  it('KiB 到 MiB 用 KiB，保留一位小数', () => {
    expect(formatBytes(KiB)).toBe('1.0 KiB')
    expect(formatBytes(12 * KiB)).toBe('12.0 KiB')
    expect(formatBytes(MiB - 1)).toBe('1024.0 KiB')
  })

  it('MiB 到 GiB 用 MiB，保留一位小数', () => {
    expect(formatBytes(MiB)).toBe('1.0 MiB')
    expect(formatBytes(10 * MiB)).toBe('10.0 MiB')
    expect(formatBytes(640 * MiB)).toBe('640.0 MiB')
    expect(formatBytes(GiB - 1)).toBe('1024.0 MiB')
  })

  it('GiB 起用 GiB，保留一位小数（1 GiB 也显示 1.0 GiB）', () => {
    expect(formatBytes(GiB)).toBe('1.0 GiB')
    expect(formatBytes(1.6 * GiB)).toBe('1.6 GiB')
    expect(formatBytes(10 * GiB + 512 * MiB)).toBe('10.5 GiB')
  })

  it('安装包这类真实大小显示成 MiB：233,270,318 字节 = 222.5 MiB', () => {
    expect(formatBytes(233270318)).toBe('222.5 MiB')
  })

  it('0、负数与非数字都显示 0 B', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-1)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
  })
})

describe('formatBps', () => {
  it('与字节同一套单位，末尾加 /s', () => {
    expect(formatBps(0)).toBe('0 B/s')
    expect(formatBps(12 * MiB)).toBe('12.0 MiB/s')
  })
})

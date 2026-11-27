import { describe, expect, it } from 'vitest'
import { formatBytes } from '@/utils/format-bytes.js'

const KiB = 1024
const MiB = 1024 * KiB
const GiB = 1024 * MiB

describe('formatBytes', () => {
  it('小于 1 MiB 仍用 KB（向上取整）', () => {
    expect(formatBytes(0)).toBe('0 KB')
    expect(formatBytes(1)).toBe('1 KB')
    expect(formatBytes(KiB)).toBe('1 KB')
    expect(formatBytes(MiB - 1)).toBe('1024 KB')
  })

  it('1 MiB 到 1 GiB 用 MB，保留一位小数', () => {
    expect(formatBytes(MiB)).toBe('1.0 MB')
    expect(formatBytes(9 * MiB)).toBe('9.0 MB')
    expect(formatBytes(640 * MiB)).toBe('640.0 MB')
    expect(formatBytes(GiB - 1)).toBe('1024.0 MB')
  })

  it('1 GiB 起用 GB，保留一位小数（1 GB 也显示 1.0 GB）', () => {
    expect(formatBytes(GiB)).toBe('1.0 GB')
    expect(formatBytes(1.6 * GiB)).toBe('1.6 GB')
    expect(formatBytes(10 * GiB + 512 * MiB)).toBe('10.5 GB')
  })
})

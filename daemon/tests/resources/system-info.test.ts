/**
 * src/resources/system-info.ts 单元测试
 */
import { describe, expect, it } from 'vitest'
import {
  computeCpuMax,
  computeMemoryBytes,
  finalizeSystemMemory,
  parseCpuMax,
  parseDarwinActiveBytes,
  readSystemMemory,
} from '../../src/resources/system-info'

describe('computeCpuMax', () => {
  it('computes 70% of 16 cores with default period', () => {
    // 16 cores × 70% × 100000 = 1120000
    const result = computeCpuMax(70, 16)
    expect(result).toBe('1120000 100000')
  })

  it('computes 50% of 4 cores', () => {
    // 4 cores × 50% × 100000 = 200000
    const result = computeCpuMax(50, 4)
    expect(result).toBe('200000 100000')
  })

  it('handles 1 core', () => {
    const result = computeCpuMax(100, 1)
    expect(result).toBe('100000 100000')
  })

  it('handles custom period', () => {
    const result = computeCpuMax(50, 4, 200_000)
    // 4 × 0.5 × 200000 = 400000
    expect(result).toBe('400000 200000')
  })

  it('minimum quota is 1', () => {
    const result = computeCpuMax(0.001, 1)
    expect(result).toBe('1 100000')
  })
})

describe('computeMemoryBytes', () => {
  it('computes 50% of 16GB', () => {
    const mem16gb = 16 * 1024 * 1024 * 1024
    const result = computeMemoryBytes(50, mem16gb)
    expect(result).toBe(String(8 * 1024 * 1024 * 1024))
  })

  it('computes 30% of 8GB', () => {
    const mem8gb = 8 * 1024 * 1024 * 1024
    const result = computeMemoryBytes(30, mem8gb)
    // 8GB × 0.3 = 2.4GB = 2576980377
    expect(result).toBe(String(Math.floor(8 * 1024 * 1024 * 1024 * 0.3)))
  })

  it('minimum is 1 byte', () => {
    const result = computeMemoryBytes(0.001, 1024)
    expect(result).toBe('1')
  })
})

describe('parseCpuMax', () => {
  it('parses numeric quota', () => {
    const result = parseCpuMax('1120000 100000')
    expect(result.quota).toBe(1120000)
    expect(result.period).toBe(100000)
    expect(result.isMax).toBe(false)
  })

  it('parses max (unlimited)', () => {
    const result = parseCpuMax('max 100000')
    expect(result.isMax).toBe(true)
    expect(result.period).toBe(100000)
  })

  it('handles empty string', () => {
    const result = parseCpuMax('')
    expect(result.isMax).toBe(true)
  })

  it('handles trailing newline', () => {
    const result = parseCpuMax('560000 100000\n')
    expect(result.quota).toBe(560000)
    expect(result.isMax).toBe(false)
  })
})

const VM_STAT_SAMPLE =
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               37129.\nPages active:                            343695.\nPages inactive:                          327725.\nPages speculative:                        19320.\nPages throttled:                              0.\nPages wired down:                        136541.\nPages purgeable:                          11222.\n"Translation faults":                  39704789.\nPages copy-on-write:                    1934693.\nPages zero filled:                     18849677.\nPages reactivated:                      5349803.\nPages purged:                           1100401.\nFile-backed pages:                       232467.\nAnonymous pages:                         458273.\nPages stored in compressor:             1264516.\nPages occupied by compressor:            476118.\nDecompressions:                         9792728.\nCompressions:                          12627996.\nPageins:                                9397618.\nPageouts:                                548430.\nSwapins:                                 446833.\nSwapouts:                                449387.'

describe('parseDarwinActiveBytes', () => {
  it('computes active bytes from vm_stat with 16K pages', () => {
    // anonymous 458273 - purgeable 11222 + wired 136541 + compressor 476118 = 1059710 pages
    expect(parseDarwinActiveBytes(VM_STAT_SAMPLE)).toBe(1059710 * 16384)
  })

  it('handles 4K pages', () => {
    const fourK = VM_STAT_SAMPLE.replace('16384', '4096')
    expect(parseDarwinActiveBytes(fourK)).toBe(1059710 * 4096)
  })

  it('returns null when a required counter is missing', () => {
    expect(parseDarwinActiveBytes(VM_STAT_SAMPLE.replace(/Anonymous pages:.*\n/, ''))).toBeNull()
    expect(
      parseDarwinActiveBytes(VM_STAT_SAMPLE.replace(/Pages occupied by compressor:.*\n/, '')),
    ).toBeNull()
  })
})

describe('finalizeSystemMemory', () => {
  it('clamps available and computes usedPercent', () => {
    expect(finalizeSystemMemory(1000, 250)).toEqual({
      totalBytes: 1000,
      availableBytes: 250,
      usedPercent: 75,
    })
  })

  it('clamps available above total to 0% used', () => {
    expect(finalizeSystemMemory(1000, 5000)?.usedPercent).toBe(0)
  })

  it('clamps negative available to 100% used', () => {
    expect(finalizeSystemMemory(1000, -5)?.usedPercent).toBe(100)
  })

  it('returns null for non-positive total or non-finite available', () => {
    expect(finalizeSystemMemory(0, 0)).toBeNull()
    expect(finalizeSystemMemory(Number.NaN, 1)).toBeNull()
    expect(finalizeSystemMemory(1000, Number.NaN)).toBeNull()
  })
})

describe('readSystemMemory', () => {
  it('linux reads MemTotal/MemAvailable from /proc/meminfo', async () => {
    const result = await readSystemMemory({
      platform: 'linux',
      readProcMemInfo: async () => 'MemTotal:       1000 kB\nMemAvailable:    250 kB\n',
      totalmem: () => 999,
      freemem: () => 999,
    })
    expect(result).toEqual({ totalBytes: 1000 * 1024, availableBytes: 250 * 1024, usedPercent: 75 })
  })

  it('linux falls back to os.freemem when /proc is unavailable', async () => {
    const result = await readSystemMemory({
      platform: 'linux',
      readProcMemInfo: async () => null,
      totalmem: () => 1000,
      freemem: () => 400,
    })
    expect(result?.usedPercent).toBe(60)
  })

  it('darwin derives available from vm_stat active memory', async () => {
    const activeBytes = 1059710 * 16384
    const result = await readSystemMemory({
      platform: 'darwin',
      runVmStat: async () => VM_STAT_SAMPLE,
      totalmem: () => activeBytes * 2,
    })
    expect(result?.usedPercent).toBe(50)
  })

  it('darwin returns null when vm_stat is unavailable', async () => {
    expect(await readSystemMemory({ platform: 'darwin', runVmStat: async () => null })).toBeNull()
  })

  it('windows/other uses totalmem/freemem', async () => {
    const result = await readSystemMemory({
      platform: 'win32',
      totalmem: () => 8_000_000_000,
      freemem: () => 2_000_000_000,
    })
    expect(result).toEqual({
      totalBytes: 8_000_000_000,
      availableBytes: 2_000_000_000,
      usedPercent: 75,
    })
  })
})

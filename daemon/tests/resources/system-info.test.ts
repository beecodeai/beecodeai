/**
 * src/resources/system-info.ts 单元测试
 */
import { describe, expect, it } from 'vitest'
import { computeCpuMax, computeMemoryBytes, parseCpuMax } from '../../src/resources/system-info'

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

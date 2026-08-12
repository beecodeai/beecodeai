/**
 * src/resources/utils.ts 扩展函数测试
 *
 * 测试新增的 cgroup 文件解析函数：
 * - parseMemoryStat: memory.stat 解析（anon/file 等）
 * - parseMemoryEvents: memory.events 解析（high/oom_kill 等）
 * - parsePressure: *.pressure 文件解析（some/full avg10/avg60/avg300）
 */
import { describe, expect, it } from 'vitest'
import { parseMemoryEvents, parseMemoryStat, parsePressure } from '../../src/resources/utils'

describe('parseMemoryStat', () => {
  it('parses anon and file from memory.stat', () => {
    const content = [
      'anon 1048576',
      'file 2097152',
      'kernel 524288',
      'kernel_stack 65536',
      'pgfault 100',
      'pgmajfault 5',
    ].join('\n')

    const result = parseMemoryStat(content)
    expect(result.anon).toBe(1048576)
    expect(result.file).toBe(2097152)
  })

  it('returns 0 for missing fields', () => {
    const content = 'kernel 524288\n'
    const result = parseMemoryStat(content)
    expect(result.anon).toBe(0)
    expect(result.file).toBe(0)
  })

  it('handles empty string', () => {
    const result = parseMemoryStat('')
    expect(result.anon).toBe(0)
    expect(result.file).toBe(0)
  })

  it('handles extra whitespace', () => {
    const content = '  anon  1048576  \n  file  2097152  \n'
    const result = parseMemoryStat(content)
    expect(result.anon).toBe(1048576)
    expect(result.file).toBe(2097152)
  })
})

describe('parseMemoryEvents', () => {
  it('parses all memory event fields', () => {
    const content = 'low 0\nhigh 10\nmax 2\noom 1\noom_kill 1\noom_group_kill 0\n'
    const result = parseMemoryEvents(content)
    expect(result.high).toBe(10)
    expect(result.max).toBe(2)
    expect(result.oom).toBe(1)
    expect(result.oomKill).toBe(1)
    expect(result.oomGroupKill).toBe(0)
  })

  it('returns 0 for missing fields', () => {
    const content = 'high 5\n'
    const result = parseMemoryEvents(content)
    expect(result.high).toBe(5)
    expect(result.max).toBe(0)
    expect(result.oom).toBe(0)
    expect(result.oomKill).toBe(0)
    expect(result.oomGroupKill).toBe(0)
  })

  it('handles empty string', () => {
    const result = parseMemoryEvents('')
    expect(result.high).toBe(0)
    expect(result.max).toBe(0)
    expect(result.oom).toBe(0)
    expect(result.oomKill).toBe(0)
    expect(result.oomGroupKill).toBe(0)
  })
})

describe('parsePressure', () => {
  it('parses some and full lines', () => {
    const content = [
      'some avg10=4.50 avg60=2.30 avg300=1.00 total=123456',
      'full avg10=1.20 avg60=0.50 avg300=0.20 total=56789',
    ].join('\n')

    const result = parsePressure(content)
    expect(result.some.avg10).toBeCloseTo(4.5)
    expect(result.some.avg60).toBeCloseTo(2.3)
    expect(result.some.avg300).toBeCloseTo(1.0)
    expect(result.some.total).toBe(123456)
    expect(result.full.avg10).toBeCloseTo(1.2)
    expect(result.full.avg60).toBeCloseTo(0.5)
    expect(result.full.avg300).toBeCloseTo(0.2)
    expect(result.full.total).toBe(56789)
  })

  it('handles missing full line', () => {
    const content = 'some avg10=10.00 avg60=5.00 avg300=2.00 total=999\n'
    const result = parsePressure(content)
    expect(result.some.avg10).toBeCloseTo(10.0)
    expect(result.full.avg10).toBe(0)
    expect(result.full.total).toBe(0)
  })

  it('handles empty string', () => {
    const result = parsePressure('')
    expect(result.some.avg10).toBe(0)
    expect(result.full.avg10).toBe(0)
  })

  it('handles integer total values', () => {
    const content =
      'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
    const result = parsePressure(content)
    expect(result.some.total).toBe(0)
    expect(result.full.total).toBe(0)
  })
})

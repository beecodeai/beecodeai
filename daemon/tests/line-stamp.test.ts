import { describe, expect, it } from 'vitest'
import { installConsoleBridge } from '../src/console-bridge'
import { createLineStamper, formatNow } from '../src/line-stamp'

const TS = '2026-11-03 20:00:00'
const stamp = () => createLineStamper(() => TS)

describe('createLineStamper', () => {
  it('prefixes every line of a multi-line write', () => {
    const a = stamp()
    expect(a('one\ntwo\n')).toBe(`${TS} one\n${TS} two\n`)
  })

  it('keeps state across an empty write so the next line is still stamped', () => {
    // 空写入会把状态误置成"不在行首"，导致紧随其后的第一行丢时间戳。
    const a = stamp()
    expect(a('')).toBe('')
    expect(a('hello\n')).toBe(`${TS} hello\n`)
  })

  it('does not repeat the prefix when a line spans chunks', () => {
    const a = stamp()
    expect(a('par')).toBe(`${TS} par`)
    expect(a('tial\n')).toBe('tial\n')
  })

  it('does not stamp the empty trailing line produced by a final newline', () => {
    const a = stamp()
    expect(a('only\n')).toBe(`${TS} only\n`)
    expect(a('next\n')).toBe(`${TS} next\n`)
  })

  it('stamps the first line after a chunk ending without newline is continued', () => {
    const a = stamp()
    expect(a('a\nb')).toBe(`${TS} a\n${TS} b`)
    expect(a('c\n')).toBe('c\n')
  })
})

describe('formatNow', () => {
  it('formats local time with milliseconds and offset', () => {
    // 固定时刻 + 正则校验偏移，避免测试机时区不同导致断言失败。
    expect(formatNow(new Date(2026, 10, 3, 20, 5, 7, 42))).toMatch(
      /^2026-11-03 20:05:07\.042[+-]\d{2}:\d{2}$/,
    )
  })
})

describe('installConsoleBridge', () => {
  it('routes console.log through process.stdout.write with util.format semantics', () => {
    const originalLog = console.log
    const originalWrite = process.stdout.write
    const writes: string[] = []
    process.stdout.write = ((chunk: string) => {
      writes.push(String(chunk))
      return true
    }) as typeof process.stdout.write
    try {
      installConsoleBridge()
      console.log('task %s done, %d items', 't1', 3)
      expect(writes).toEqual(['task t1 done, 3 items\n'])
    } finally {
      console.log = originalLog
      process.stdout.write = originalWrite
    }
  })
})

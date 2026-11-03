import { describe, expect, it } from 'vitest'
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
  it('formats local time as yyyy-MM-dd HH:mm:ss', () => {
    expect(formatNow(new Date(2026, 10, 3, 20, 5, 7))).toBe('2026-11-03 20:05:07')
  })
})

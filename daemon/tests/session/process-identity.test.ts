import { describe, expect, it } from 'vitest'
import {
  parseDarwinBootIdentity,
  parseDarwinProcessIdentity,
  parseWindowsBootIdentity,
  parseWindowsProcessIdentity,
} from '../../src/session/message-store/process-identity'

describe('macOS process identity', () => {
  it('derives a stable boot identity from kern.boottime', () => {
    expect(
      parseDarwinBootIdentity('{ sec = 1786930000, usec = 123456 } Sat Aug 17 09:26:40 2026'),
    ).toBe('darwin:1786930000:123456')
  })

  it('parses ps state and process start time', () => {
    const identity = parseDarwinProcessIdentity('S+  Sat Aug 17 10:57:03 2026')
    expect(identity.state).toBe('S+')
    expect(identity.starttime).toBe(Date.parse('Sat Aug 17 10:57:03 2026'))
  })

  it('rejects malformed kernel and process output', () => {
    expect(() => parseDarwinBootIdentity('not a boot time')).toThrow(/kern.boottime/)
    expect(() => parseDarwinProcessIdentity('not a process identity')).toThrow(/process identity/)
  })
})

describe('Windows process identity', () => {
  it('parses boot and process start timestamps emitted by Windows PowerShell', () => {
    expect(parseWindowsBootIdentity('1787500000123\r\n')).toBe('windows:1787500000123')
    expect(parseWindowsProcessIdentity('1787510000456\r\n')).toEqual({
      state: 'R',
      starttime: 1787510000456,
    })
  })

  it('rejects malformed timestamps', () => {
    expect(() => parseWindowsBootIdentity('not-a-time')).toThrow(/Windows boot identity/)
    expect(() => parseWindowsProcessIdentity('0')).toThrow(/Windows process identity/)
  })
})

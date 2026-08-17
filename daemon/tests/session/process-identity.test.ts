import { describe, expect, it } from 'vitest'
import {
  parseDarwinBootIdentity,
  parseDarwinProcessIdentity,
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

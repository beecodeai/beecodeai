import { describe, expect, it } from 'vitest'
import { readServerId } from '../../src/server-id.js'
import { assertReportBuildServerId } from '../../src/site-api-origin.js'

describe('readServerId', () => {
  it('reads and trims the injected value', () => {
    expect(readServerId({ BEECODEAI_SERVER_ID: '  0123456789abcdef  ' })).toBe('0123456789abcdef')
  })

  it('returns null for missing, blank or overlong values', () => {
    expect(readServerId({})).toBeNull()
    expect(readServerId({ BEECODEAI_SERVER_ID: '   ' })).toBeNull()
    expect(readServerId({ BEECODEAI_SERVER_ID: 'a'.repeat(65) })).toBeNull()
    expect(readServerId({ BEECODEAI_SERVER_ID: 'a'.repeat(64) })).toBe('a'.repeat(64))
  })
})

describe('assertReportBuildServerId', () => {
  it('does not require an id when the build does not report', () => {
    expect(() => assertReportBuildServerId('', null)).not.toThrow()
  })

  it('accepts a report build with the injected id', () => {
    expect(() => assertReportBuildServerId('https://code.ezboti.com', 'abc')).not.toThrow()
  })

  it('fails fast when a report build has no id', () => {
    expect(() => assertReportBuildServerId('https://code.ezboti.com', null)).toThrow(
      /BEECODEAI_SERVER_ID/,
    )
  })
})

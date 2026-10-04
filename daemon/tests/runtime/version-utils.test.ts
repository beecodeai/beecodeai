import { describe, expect, it } from 'vitest'
import { compareSemver, extractSemver, isNewerVersion } from '../../src/runtime/version-utils'

describe('extractSemver', () => {
  it.each([
    ['2.1.289 (Claude Code)', '2.1.289'],
    ['codex-cli 0.160.0', '0.160.0'],
    [' 1.53.0', '1.53.0'],
    ['0.2.0-rc.2', '0.2.0-rc.2'],
    ['ccusage 20.0.26', '20.0.26'],
    ['2.1.1', '2.1.1'],
  ])('extracts %s -> %s', (raw, expected) => {
    expect(extractSemver(raw)).toBe(expected)
  })

  it('returns undefined when no version is present', () => {
    expect(extractSemver('no version here')).toBeUndefined()
    expect(extractSemver(undefined)).toBeUndefined()
  })
})

describe('isNewerVersion', () => {
  it('detects newer patch and minor versions', () => {
    expect(isNewerVersion('2.1.300', '2.1.289')).toBe(true)
    expect(isNewerVersion('2.2.0', '2.1.289')).toBe(true)
    expect(isNewerVersion('3.0.0', '2.9.9')).toBe(true)
  })

  it('treats equal versions as not newer', () => {
    expect(isNewerVersion('2.1.289', '2.1.289')).toBe(false)
  })

  it('treats a release as newer than its prerelease', () => {
    expect(isNewerVersion('0.2.0', '0.2.0-rc.2')).toBe(true)
    expect(isNewerVersion('0.2.0-rc.2', '0.2.0-rc.1')).toBe(true)
    expect(isNewerVersion('0.2.0-rc.1', '0.2.0-rc.2')).toBe(false)
  })

  it('returns false on missing or unparsable input', () => {
    expect(isNewerVersion(undefined, '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.0', undefined)).toBe(false)
    expect(isNewerVersion('not-a-version', '1.0.0')).toBe(false)
  })
})

describe('compareSemver', () => {
  it('orders versions', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0)
    expect(compareSemver('1.0.0', '2.0.0')).toBeLessThan(0)
    expect(compareSemver('2.0.0', '1.0.0')).toBeGreaterThan(0)
  })
})

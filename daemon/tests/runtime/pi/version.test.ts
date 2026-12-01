import { describe, expect, it } from 'vitest'
import {
  isPiNodeVersionSupported,
  PI_CODEMODE_MIN_VERSION,
  supportsPiCodemode,
} from '../../../src/runtime/pi/compatibility'

describe('Pi Node.js compatibility', () => {
  it.each([
    ['v22.18.0', false],
    ['v22.19.0', true],
    ['v23.0.0', true],
    ['v24.0.0', true],
    ['node v26.3.1', true],
    ['unknown', false],
  ])('classifies %s as supported=%s', (version, supported) => {
    expect(isPiNodeVersionSupported(version)).toBe(supported)
  })
})

describe('Pi codemode compatibility', () => {
  it('requires 1.1.0: the +name tool syntax and its silent empty-tools trap', () => {
    expect(PI_CODEMODE_MIN_VERSION).toBe('1.1.0')
    expect(supportsPiCodemode('0.87.1')).toBe(false)
    expect(supportsPiCodemode('0.99.0')).toBe(false)
    expect(supportsPiCodemode('1.0.4')).toBe(false)
    expect(supportsPiCodemode('1.1.0')).toBe(true)
    expect(supportsPiCodemode('1.5.1')).toBe(true)
    expect(supportsPiCodemode('pi 1.7.0')).toBe(true)
  })

  it('fails closed when the version is missing or unparsable', () => {
    expect(supportsPiCodemode(undefined)).toBe(false)
    expect(supportsPiCodemode('')).toBe(false)
    expect(supportsPiCodemode('dev-build')).toBe(false)
  })
})

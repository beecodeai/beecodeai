import { describe, expect, it } from 'vitest'
import { isPiNodeVersionSupported } from '../../../src/runtime/pi/compatibility'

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

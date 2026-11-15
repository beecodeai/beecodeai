import { describe, expect, it } from 'vitest'
import { canonicalComputerPlatform } from '../../src/computer-platform.js'

describe('canonicalComputerPlatform', () => {
  it.each([
    ['linux', 'linux'],
    ['darwin', 'macos'],
    ['macos', 'macos'],
    ['win32', 'windows'],
    ['windows', 'windows'],
    ['android', 'android'],
  ])('maps %s to %s', (input, expected) => {
    expect(canonicalComputerPlatform(input)).toBe(expected)
  })

  it('keeps missing and unknown platform facts unavailable', () => {
    expect(canonicalComputerPlatform(null)).toBeNull()
    expect(canonicalComputerPlatform('freebsd')).toBeNull()
  })
})

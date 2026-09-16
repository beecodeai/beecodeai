import { describe, expect, it } from 'vitest'
import { isDeepSeekHarnessNodeVersionSupported } from '../../../src/runtime/deepseekharness/compatibility'

describe('DeepSeek Harness compatibility', () => {
  it.each([
    ['v22.18.0', false],
    ['v22.19.0', true],
    ['v23.9.0', false],
    ['v24.0.0', true],
    ['v26.1.0', true],
    ['unknown', false],
  ])('checks Node version %s', (version, supported) => {
    expect(isDeepSeekHarnessNodeVersionSupported(version)).toBe(supported)
  })
})

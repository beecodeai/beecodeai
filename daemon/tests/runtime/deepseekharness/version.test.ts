import { describe, expect, it } from 'vitest'
import { isDeepSeekHarnessNodeVersionSupported } from '../../../src/runtime/deepseekharness/compatibility'
import { isDeepSeekHarnessVersionSupported } from '../../../src/runtime/deepseekharness/version'

describe('DeepSeek Harness compatibility', () => {
  it.each([
    ['0.1.2-rc.0', false],
    ['0.1.2-rc.1', true],
    ['0.1.2', true],
    ['0.1.3-alpha.1', true],
    ['1.0.0', true],
    ['garbage', false],
  ])('checks DSH version %s', (version, supported) => {
    expect(isDeepSeekHarnessVersionSupported(version)).toBe(supported)
  })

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

import { describe, expect, it } from 'vitest'
import {
  isDeepSeekHarnessNodeVersionSupported,
  isDeepSeekHarnessVersionSupported,
} from '../../../src/runtime/deepseekharness/compatibility'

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

  it.each([
    ['0.1.5', false],
    ['0.1.5-rc.1', false],
    ['0.2.0-rc.2', true],
    ['0.2.0', true],
    ['0.3.0', true],
    ['1.0.0', true],
    ['unknown', false],
  ])('checks DSH version %s', (version, supported) => {
    expect(isDeepSeekHarnessVersionSupported(version)).toBe(supported)
  })
})

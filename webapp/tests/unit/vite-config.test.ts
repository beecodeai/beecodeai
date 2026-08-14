import { describe, expect, it } from 'vitest'
import { resolveWebBase } from '../../vite.config'

describe('Webapp build base', () => {
  it('preserves the Capacitor default and accepts an explicit Web deployment root', () => {
    expect(resolveWebBase(undefined)).toBe('./')
    expect(resolveWebBase('/')).toBe('/')
    expect(() => resolveWebBase('/nested/')).toThrow(/must be \//)
  })
})

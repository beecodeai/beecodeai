import { describe, expect, it } from 'vitest'
import config from '../../vite.config'

describe('Vite Web base', () => {
  it('uses the same root-relative asset base for Web and Capacitor builds', () => {
    expect(config.base).toBe('/')
  })
})

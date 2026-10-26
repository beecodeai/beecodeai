import { describe, expect, it } from 'vitest'
import { audienceForServerMethod } from '../../src/route-audience.js'

describe('repo/provision audience', () => {
  it('is human-only (retry is a user action)', () => {
    expect(audienceForServerMethod('repo/provision')).toBe('human')
  })
})

import { describe, expect, it } from 'vitest'
import { createRouter } from '../src/router-setup'

describe('model provider routes', () => {
  it('does not expose the removed configuration-file sync route', () => {
    expect(createRouter().has('modelProvider/sync')).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import { DaemonResourceParamsSchema } from '../../src/schemas/wire-inbound/daemon'

describe('DaemonResourceParamsSchema', () => {
  it('keeps background resource callers on the lightweight path by default', () => {
    expect(DaemonResourceParamsSchema.parse({})).toEqual({ includeBtrfs: false })
  })

  it('accepts an explicit live BTRFS query', () => {
    expect(DaemonResourceParamsSchema.parse({ includeBtrfs: true })).toEqual({
      includeBtrfs: true,
    })
  })
})

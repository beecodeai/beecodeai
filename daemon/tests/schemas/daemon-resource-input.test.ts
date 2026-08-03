import { describe, expect, it } from 'vitest'
import { DaemonResourceParamsSchema } from '../../src/schemas/wire-inbound/daemon'

describe('DaemonResourceParamsSchema', () => {
  it('keeps background resource callers on the lightweight path by default', () => {
    expect(DaemonResourceParamsSchema.parse({})).toEqual({ include_btrfs: false })
  })

  it('accepts an explicit live BTRFS query', () => {
    expect(DaemonResourceParamsSchema.parse({ include_btrfs: true })).toEqual({
      include_btrfs: true,
    })
  })
})

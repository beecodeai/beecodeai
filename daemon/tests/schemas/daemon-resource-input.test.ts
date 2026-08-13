import { describe, expect, it } from 'vitest'
import { DaemonResourceParamsSchema } from '../../src/schemas/wire-inbound/daemon'

describe('DaemonResourceParamsSchema', () => {
  it('accepts the canonical empty request and ignores future fields', () => {
    expect(DaemonResourceParamsSchema.parse({})).toEqual({})
    expect(DaemonResourceParamsSchema.parse({ futureExtension: true })).toEqual({})
  })
})

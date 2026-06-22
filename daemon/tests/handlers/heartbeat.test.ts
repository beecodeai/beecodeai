import { describe, expect, it } from 'vitest'
import { handlePing } from '../../src/handlers/heartbeat'
import type { HandlerCtx } from '../../src/rpc'
import { AckPongSchema } from '../../src/schemas/wire-outbound/flags'

describe('handlePing', () => {
  it('returns { pong: true } per wire-protocol-v4 §6.1', async () => {
    const result = await handlePing({} as HandlerCtx, {})
    expect(result).toEqual({ pong: true })
    expect(() => AckPongSchema.parse(result)).not.toThrow()
  })
})

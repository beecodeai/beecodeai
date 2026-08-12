/**
 * StreamEvent zod schema 单测 (v4.2)
 *
 * 验证 stream.ts 中 daemon 边界自校验用的 discriminated union schema。
 * v4.2 改动：End 删除，新增 SessionTerminated。
 */

import { describe, expect, it } from 'vitest'
import {
  StreamEventSchema,
  StreamEventSDKMessageSchema,
  StreamEventSessionTerminatedSchema,
} from '../../src/schemas/stream'

const base = { sessionId: 's1', seq: 0 }

describe('StreamEventSDKMessageSchema', () => {
  it('accepts SDKMessage event with arbitrary data', () => {
    const ev = { ...base, type: 'SDKMessage' as const, data: { whatever: 1 } }
    expect(StreamEventSDKMessageSchema.parse(ev)).toEqual(ev)
  })
  it('rejects wrong type literal', () => {
    expect(() => StreamEventSDKMessageSchema.parse({ ...base, type: 'X', data: {} })).toThrow()
  })
})

describe('StreamEventSessionTerminatedSchema', () => {
  it('accepts dead with error', () => {
    const ev = {
      ...base,
      type: 'SessionTerminated' as const,
      data: { reason: 'dead' as const, error: { code: 'SessionDead', message: 'boom' } },
    }
    expect(StreamEventSessionTerminatedSchema.parse(ev)).toEqual(ev)
  })
  it('accepts closed without error', () => {
    const ev = {
      ...base,
      type: 'SessionTerminated' as const,
      data: { reason: 'closed' as const },
    }
    expect(StreamEventSessionTerminatedSchema.parse(ev)).toEqual(ev)
  })
  it('rejects unknown reason', () => {
    expect(() =>
      StreamEventSessionTerminatedSchema.parse({
        ...base,
        type: 'SessionTerminated',
        data: { reason: 'foo' },
      }),
    ).toThrow()
  })
  it('rejects malformed error', () => {
    expect(() =>
      StreamEventSessionTerminatedSchema.parse({
        ...base,
        type: 'SessionTerminated',
        data: { reason: 'dead', error: { code: 'X' } },
      }),
    ).toThrow()
  })
})

describe('StreamEventSchema (discriminated union)', () => {
  it('routes SDKMessage by type', () => {
    const ev = { ...base, type: 'SDKMessage' as const, data: { x: 1 } }
    expect(StreamEventSchema.parse(ev)).toEqual(ev)
  })
  it('routes SessionTerminated by type', () => {
    const ev = {
      ...base,
      type: 'SessionTerminated' as const,
      data: { reason: 'closed' as const },
    }
    expect(StreamEventSchema.parse(ev)).toEqual(ev)
  })
  it('rejects unknown type', () => {
    expect(() => StreamEventSchema.parse({ ...base, type: 'Bogus', data: {} })).toThrow()
  })
  it('rejects missing sessionId', () => {
    expect(() => StreamEventSchema.parse({ seq: 0, type: 'SDKMessage', data: {} })).toThrow()
  })
  it('rejects missing seq', () => {
    expect(() =>
      StreamEventSchema.parse({ sessionId: 's', type: 'SDKMessage', data: {} }),
    ).toThrow()
  })
})

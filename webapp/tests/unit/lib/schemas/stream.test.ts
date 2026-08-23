/**
 * StreamEvent 类型单元测试 — wire protocol v4.2
 *
 * 测试意图：验证 stream.ts 的 discriminated union 在 v4.2 下：
 * - 4 个变体：SDKMessage / SDKCallback / SDKCallbackResolve / SessionTerminated
 * - 已删除 StreamEventEnd（'End' 不再是合法 type）
 * - SessionTerminated 形状：data.reason 'dead'|'closed'，可选 data.error{code,message}
 *
 * stream.ts 为纯类型定义，无运行时逻辑。这里用值构造 + discriminant 分发
 * 间接验证类型契约（编译期 + 运行期双重检查）。
 */

import { describe, expect, it } from 'vitest'
import type {
  StreamEvent,
  StreamEventSDKCallback,
  StreamEventSDKCallbackResolve,
  StreamEventSDKMessage,
  StreamEventSessionTerminated,
} from '@/lib/schemas/stream.js'

describe('StreamEvent — v4.2 discriminated union', () => {
  it('SDKMessage 变体携带 type/data/sessionId/seq', () => {
    const ev: StreamEventSDKMessage = {
      type: 'SDKMessage',
      data: { type: 'result', subtype: 'success' } as never,
      sessionId: 11,
      seq: 3,
    }
    expect(ev.type).toBe('SDKMessage')
    expect(ev.sessionId).toBe(11)
    expect(ev.seq).toBe(3)
  })

  it('SDKCallback 变体携带 type/data/sessionId/seq', () => {
    const ev: StreamEventSDKCallback = {
      type: 'SDKCallback',
      data: { type: 'can_use_tool' } as never,
      sessionId: 11,
      seq: 4,
    }
    expect(ev.type).toBe('SDKCallback')
  })

  it('SDKCallbackResolve 变体携带 type/data/sessionId/seq', () => {
    const ev: StreamEventSDKCallbackResolve = {
      type: 'SDKCallbackResolve',
      data: { type: 'can_use_tool_resolve' } as never,
      sessionId: 11,
      seq: 5,
    }
    expect(ev.type).toBe('SDKCallbackResolve')
  })

  it('SessionTerminated 变体携带 reason:dead 与可选 error', () => {
    const ev: StreamEventSessionTerminated = {
      type: 'SessionTerminated',
      data: { reason: 'dead', error: { code: 'TransportError', message: 'subprocess exited' } },
      sessionId: 11,
      seq: 99,
    }
    expect(ev.type).toBe('SessionTerminated')
    expect(ev.data.reason).toBe('dead')
    expect(ev.data.error?.code).toBe('TransportError')
  })

  it('SessionTerminated 变体 reason:closed 可不带 error', () => {
    const ev: StreamEventSessionTerminated = {
      type: 'SessionTerminated',
      data: { reason: 'closed' },
      sessionId: 11,
      seq: 100,
    }
    expect(ev.data.reason).toBe('closed')
    expect(ev.data.error).toBeUndefined()
  })

  it('SessionTerminated 变体保留 Runtime closeCause', () => {
    const ev: StreamEventSessionTerminated = {
      type: 'SessionTerminated',
      data: { reason: 'closed', closeCause: 'idle_timeout' },
      sessionId: 11,
      seq: 101,
    }
    expect(ev.data.closeCause).toBe('idle_timeout')
  })

  it('discriminant 分发覆盖全部 4 个变体（穷尽 switch）', () => {
    function variantName(ev: StreamEvent): string {
      switch (ev.type) {
        case 'SDKMessage':
          return 'msg'
        case 'SDKCallback':
          return 'cb'
        case 'SDKCallbackResolve':
          return 'cb-resolve'
        case 'SessionTerminated':
          return 'terminated'
        default: {
          // 穷尽性检查：若 union 多出变体此处编译报错
          const _exhaustive: never = ev
          return _exhaustive
        }
      }
    }

    const events: StreamEvent[] = [
      { type: 'SDKMessage', data: {} as never, sessionId: 11, seq: 0 },
      { type: 'SDKCallback', data: {} as never, sessionId: 11, seq: 1 },
      { type: 'SDKCallbackResolve', data: {} as never, sessionId: 11, seq: 2 },
      { type: 'SessionTerminated', data: { reason: 'closed' }, sessionId: 11, seq: 3 },
    ]
    expect(events.map(variantName)).toEqual(['msg', 'cb', 'cb-resolve', 'terminated'])
  })
})

describe('Session relay runtime schema', () => {
  it('accepts known and unknown event types when routing identity is valid', async () => {
    const { SessionRelayEventSchema } = await import('@/lib/schemas/stream.js')
    expect(
      SessionRelayEventSchema.safeParse({ type: 'SDKMessage', sessionId: 11, seq: 1, data: {} })
        .success,
    ).toBe(true)
    expect(
      SessionRelayEventSchema.safeParse({
        type: 'FutureEvent',
        sessionId: 11,
        seq: 2,
        data: { raw: true },
      }).success,
    ).toBe(true)
  })

  it.each([
    { type: 'SDKMessage', sessionId: 0, seq: 1, data: {} },
    { type: 'SDKMessage', sessionId: 11, seq: 0, data: {} },
    { type: 'SDKMessage', sessionId: 11, seq: -1, data: {} },
    { type: 'SDKMessage', sessionId: 11, seq: 1.5, data: {} },
    { type: 'SDKMessage', sessionId: 11, seq: Number.NaN, data: {} },
  ])('rejects invalid relay identity %#', async (event) => {
    const { SessionRelayEventSchema } = await import('@/lib/schemas/stream.js')
    expect(SessionRelayEventSchema.safeParse(event).success).toBe(false)
  })
})

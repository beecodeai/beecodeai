/**
 * 单元测试 — SessionStreamBuffer (v4.2)
 *
 * v4.2 session-scoped buffer：
 *  - seq 按 sessionId 单调递增（跨 turn 累计）
 *  - 不截断历史事件，firstAvailableSeq 恒为 0
 *
 * 必测场景：
 *  - append seq 单调
 *  - getAfterSeq 增量过滤
 *  - UUID 索引查找
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { BufferEvent } from '../../src/session/buffer'
import { SessionStreamBuffer, SessionStreamBufferManager } from '../../src/session/buffer'

function sdkAssist(uuid = 'aaaaaaaa-0000-0000-0000-000000000000'): BufferEvent {
  return {
    kind: 'sdk',
    data: {
      type: 'assistant',
      uuid,
      message: { content: [{ type: 'text', text: 'hi' }] },
    } as unknown as SDKMessage,
  }
}

function sdkResult(): BufferEvent {
  return {
    kind: 'sdk',
    data: {
      type: 'result',
      subtype: 'success',
      session_id: 'sess',
      is_error: false,
    } as unknown as SDKMessage,
  }
}

function terminal(): BufferEvent {
  return { kind: 'terminal', reason: 'closed', sessionId: 'sess' }
}

// ─── SessionStreamBuffer ──────────────────────────────────────────────

describe('SessionStreamBuffer.append', () => {
  it('assigns monotonic seq starting from 0', () => {
    const b = new SessionStreamBuffer('sess')
    expect(b.append(sdkAssist())).toBe(0)
    expect(b.append(sdkAssist())).toBe(1)
    expect(b.append(sdkAssist())).toBe(2)
  })

  it('stamps sessionId on each sequenced event', () => {
    const b = new SessionStreamBuffer('sess-1')
    b.append(sdkAssist())
    const events = b.getAfterSeq(-1)
    expect(events[0]!.sessionId).toBe('sess-1')
  })

  it('notifies listeners synchronously', () => {
    const b = new SessionStreamBuffer('sess')
    const seen: number[] = []
    b.addListener((e) => seen.push(e.seq))
    b.append(sdkAssist())
    b.append(sdkAssist())
    expect(seen).toEqual([0, 1])
  })

  it('removeListener stops further notifications', () => {
    const b = new SessionStreamBuffer('sess')
    const fn = vi.fn()
    b.addListener(fn)
    b.append(sdkAssist())
    b.removeListener(fn)
    b.append(sdkAssist())
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('listener exception does not break other listeners', () => {
    const b = new SessionStreamBuffer('sess')
    const ok = vi.fn()
    b.addListener(() => {
      throw new Error('listener bug')
    })
    b.addListener(ok)
    b.append(sdkAssist())
    expect(ok).toHaveBeenCalledTimes(1)
  })

  it('accepts terminal events (reason dead/closed)', () => {
    const b = new SessionStreamBuffer('sess')
    const seq = b.append({ kind: 'terminal', reason: 'closed', sessionId: 'sess' })
    expect(seq).toBe(0)
    const seq2 = b.append({
      kind: 'terminal',
      reason: 'dead',
      sessionId: 'sess',
      error: { code: 'InternalError', message: 'boom' },
    })
    expect(seq2).toBe(1)
  })
})

describe('SessionStreamBuffer.getAfterSeq', () => {
  it('returns all events when lastSeq=-1', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist())
    b.append(sdkAssist())
    expect(b.getAfterSeq(-1).length).toBe(2)
  })

  it('returns only events with seq > lastSeq', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist())
    b.append(sdkAssist())
    b.append(sdkAssist())
    expect(b.getAfterSeq(0).map((e) => e.seq)).toEqual([1, 2])
  })

  it('returns empty when lastSeq >= largest seq', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist())
    expect(b.getAfterSeq(10)).toEqual([])
  })
})

describe('SessionStreamBuffer.firstAvailableSeq', () => {
  it('always 0 (no truncation)', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist())
    b.append(sdkResult())
    b.append(sdkAssist())
    b.append(sdkResult())
    b.append(sdkAssist())
    b.append(sdkResult())
    expect(b.firstAvailableSeq).toBe(0)
    expect(b.size).toBe(6)
  })
})

describe('SessionStreamBuffer.findSeqByUUID', () => {
  it('returns seq for SDK message with matching uuid', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist('uuid-a'))
    b.append(sdkAssist('uuid-b'))
    expect(b.findSeqByUUID('uuid-b')).toBe(1)
  })

  it('returns -1 when uuid not found', () => {
    const b = new SessionStreamBuffer('sess')
    b.append(sdkAssist('only-this'))
    expect(b.findSeqByUUID('missing')).toBe(-1)
  })
})

describe('SessionStreamBuffer.markCompleted', () => {
  it('sets completed flag', () => {
    const b = new SessionStreamBuffer('sess')
    expect(b.completed).toBe(false)
    b.markCompleted()
    expect(b.completed).toBe(true)
  })

  it('accepts events after markCompleted (best-effort)', () => {
    const b = new SessionStreamBuffer('sess')
    b.markCompleted()
    expect(() => b.append(terminal())).not.toThrow()
  })
})

// ─── SessionStreamBufferManager ───────────────────────────────────────

describe('SessionStreamBufferManager', () => {
  it('create returns a new buffer keyed by sessionId', () => {
    const m = new SessionStreamBufferManager()
    const b = m.create('sess-1')
    expect(b).toBeInstanceOf(SessionStreamBuffer)
    expect(m.get('sess-1')).toBe(b)
  })

  it('getOrCreate returns existing buffer on second call', () => {
    const m = new SessionStreamBufferManager()
    const b1 = m.getOrCreate('sess')
    const b2 = m.getOrCreate('sess')
    expect(b1).toBe(b2)
  })

  it('get returns undefined for unknown sessionId', () => {
    const m = new SessionStreamBufferManager()
    expect(m.get('missing')).toBeUndefined()
  })

  it('remove drops the buffer immediately', () => {
    const m = new SessionStreamBufferManager()
    m.create('sess')
    m.remove('sess')
    expect(m.get('sess')).toBeUndefined()
  })

  it('activeCount reflects current buffer count', () => {
    const m = new SessionStreamBufferManager()
    expect(m.activeCount).toBe(0)
    m.create('a')
    m.create('b')
    expect(m.activeCount).toBe(2)
    m.remove('a')
    expect(m.activeCount).toBe(1)
  })
})

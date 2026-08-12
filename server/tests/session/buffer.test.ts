/**
 * 单元测试 — SessionStreamBuffer (v4.3)
 *
 * v4.3: buffer 退化为 live broadcast relay。
 * seq 由 store 分配，buffer 只负责广播。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { BufferEvent, SequencedEvent } from '../../src/session/buffer'
import { SessionStreamBuffer, SessionStreamBufferManager } from '../../src/session/buffer'

function sdkAssist(): BufferEvent {
  return {
    kind: 'sdk',
    data: {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hi' }] },
    } as unknown as SDKMessage,
  }
}

function terminal(reason: 'dead' | 'closed' = 'closed'): BufferEvent {
  return { kind: 'terminal', reason, sessionId: 'sess' }
}

function sequenced(seq: number, event: BufferEvent): SequencedEvent {
  return { seq, sessionId: 'sess', timestamp: Date.now(), event }
}

// ─── SessionStreamBuffer ──────────────────────────────────────────────

describe('SessionStreamBuffer.broadcast', () => {
  it('notifies listeners synchronously', () => {
    const b = new SessionStreamBuffer('sess')
    const seen: number[] = []
    b.addListener((e) => seen.push(e.seq))
    b.broadcast(sequenced(1, sdkAssist()))
    b.broadcast(sequenced(2, sdkAssist()))
    expect(seen).toEqual([1, 2])
  })

  it('updates appendCount and lastAppendAt', () => {
    const b = new SessionStreamBuffer('sess')
    expect(b.appendCount).toBe(0)
    b.broadcast(sequenced(1, sdkAssist()))
    expect(b.appendCount).toBe(1)
    expect(b.lastAppendAt).toBeGreaterThan(0)
  })

  it('removeListener stops further notifications', () => {
    const b = new SessionStreamBuffer('sess')
    const fn = vi.fn()
    b.addListener(fn)
    b.broadcast(sequenced(1, sdkAssist()))
    b.removeListener(fn)
    b.broadcast(sequenced(2, sdkAssist()))
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('listener exception does not break other listeners', () => {
    const b = new SessionStreamBuffer('sess')
    const ok = vi.fn()
    b.addListener(() => {
      throw new Error('listener bug')
    })
    b.addListener(ok)
    b.broadcast(sequenced(1, sdkAssist()))
    expect(ok).toHaveBeenCalledTimes(1)
  })

  it('accepts terminal events', () => {
    const b = new SessionStreamBuffer('sess')
    b.broadcast(sequenced(1, terminal('closed')))
    expect(b.appendCount).toBe(1)
    b.broadcast(
      sequenced(2, {
        kind: 'terminal',
        reason: 'dead',
        sessionId: 'sess',
        error: { code: 'InternalError', message: 'boom' },
      }),
    )
    expect(b.appendCount).toBe(2)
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
    expect(() => b.broadcast(sequenced(1, terminal()))).not.toThrow()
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

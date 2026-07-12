/**
 * PiRuntimeSession 单元测试
 */

import { describe, expect, it, vi } from 'vitest'
import { PiRuntimeSession } from '../../../src/runtime/pi/PiRuntimeSession'

function makeMockChild() {
  const listeners: Array<(event: unknown) => void> = []
  const send = vi.fn().mockResolvedValue(undefined)
  const sendFireAndForget = vi.fn()
  const stop = vi.fn().mockResolvedValue(undefined)
  const onEvent = vi.fn((listener: (event: unknown) => void) => {
    listeners.push(listener)
    return () => {
      const idx = listeners.indexOf(listener)
      if (idx !== -1) listeners.splice(idx, 1)
    }
  })
  const onExit = vi.fn()

  return {
    child: {
      pid: 12345,
      send,
      sendFireAndForget,
      onEvent,
      onExit,
      stop,
      readyPromise: Promise.resolve(),
    },
    mocks: { send, sendFireAndForget, stop, onEvent, onExit },
    listeners,
    emit(event: unknown) {
      for (const l of listeners) l(event)
    },
  }
}

async function collectMessages(session: PiRuntimeSession, timeout = 500): Promise<unknown[]> {
  const results: unknown[] = []
  const iter = session.messages()
  const timer = setTimeout(() => iter.return(), timeout)
  try {
    for await (const output of iter) results.push(output)
  } catch {
    /* ignore */
  } finally {
    clearTimeout(timer)
  }
  return results
}

describe('PiRuntimeSession', () => {
  it('sessionId 和 pid', () => {
    const { child } = makeMockChild()
    const s = new PiRuntimeSession('ses-001', child as never, 12345)
    expect(s.sessionId).toBe('ses-001')
    expect(s.pid).toBe(12345)
  })

  describe('prompt', () => {
    it('idle → send({type:prompt}) → started-turn', async () => {
      const { child, mocks } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const r = await s.prompt({ text: 'hello' })
      expect(r.disposition).toBe('started-turn')
      expect(mocks.send).toHaveBeenCalledWith({ type: 'prompt', message: 'hello' })
    })

    it('turn-running → send({type:steer}) → steered-turn', async () => {
      const { child, mocks } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      await s.prompt({ text: 'first' })
      const r = await s.prompt({ text: 'second' })
      expect(r.disposition).toBe('steered-turn')
      expect(mocks.send).toHaveBeenCalledWith({ type: 'steer', message: 'second' })
    })
  })

  describe('messages', () => {
    it('接收 agent_start → system init', async () => {
      const { child, emit } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const promise = collectMessages(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_start' })
      setTimeout(() => s.close(), 30)
      const results = await promise
      expect(results.length).toBeGreaterThanOrEqual(1)
    })

    it('接收 agent_settled → terminated', async () => {
      const { child, emit } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const promise = collectMessages(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_settled' })
      setTimeout(() => s.close(), 30)
      const results = await promise
      const msgs = results.flatMap((r) => (r as { normalized: Array<{ type: string }> }).normalized)
      expect(msgs.some((m) => m.type === 'system')).toBe(true)
    })

    it('agent_end 不产生消息', async () => {
      const { child, emit } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const promise = collectMessages(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_end' })
      setTimeout(() => s.close(), 20)
      const results = await promise
      expect(results).toHaveLength(0)
    })

    it('接收 text_delta → assistant message', async () => {
      const { child, emit } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const promise = collectMessages(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello!' },
      })
      setTimeout(() => s.close(), 20)
      const msgs = (await promise).flatMap(
        (r) => (r as { normalized: Array<{ type: string }> }).normalized,
      )
      expect(msgs.some((m) => m.type === 'assistant')).toBe(true)
    })

    it('接收 tool 事件', async () => {
      const { child, emit } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      const promise = collectMessages(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'tool_execution_start',
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'echo' },
      })
      emit({
        type: 'tool_execution_end',
        toolCallId: 'c1',
        toolName: 'bash',
        result: 'ok',
        isError: false,
      })
      setTimeout(() => s.close(), 20)
      const msgs = (await promise).flatMap(
        (r) => (r as { normalized: Array<{ type: string }> }).normalized,
      )
      expect(msgs.some((m) => m.type === 'assistant')).toBe(true)
      expect(msgs.some((m) => m.type === 'user')).toBe(true)
    })
  })

  describe('interrupt', () => {
    it('使用 sendFireAndForget（abort 不回 response）', async () => {
      const { child, mocks } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      await s.interrupt()
      expect(mocks.sendFireAndForget).toHaveBeenCalledWith({ type: 'abort' })
    })
  })

  describe('close', () => {
    it('child.stop()', async () => {
      const { child, mocks } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      await s.close()
      expect(mocks.stop).toHaveBeenCalled()
    })

    it('重复 close 只执行一次', async () => {
      const { child, mocks } = makeMockChild()
      const s = new PiRuntimeSession('ses-001', child as never, 12345)
      await s.close()
      await s.close()
      expect(mocks.stop).toHaveBeenCalledTimes(1)
    })
  })
})

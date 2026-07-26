/**
 * PiRuntimeSession 单元测试 — 包装 Pi 官方 RpcClient
 */

import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import * as piConverter from '../../../src/runtime/pi/converter'
import { PiRuntimeSession } from '../../../src/runtime/pi/PiRuntimeSession'

function makeMockRpcClient() {
  const listeners: Array<(event: unknown) => void> = []
  const stop = vi.fn().mockResolvedValue(undefined)
  const prompt = vi.fn().mockResolvedValue(undefined)
  const steer = vi.fn().mockResolvedValue(undefined)
  const abort = vi.fn().mockResolvedValue(undefined)
  const onEvent = vi.fn((listener: (event: unknown) => void) => {
    listeners.push(listener)
    return () => {
      const idx = listeners.indexOf(listener)
      if (idx !== -1) listeners.splice(idx, 1)
    }
  })

  return {
    client: { process: { pid: 12345 }, stop, prompt, steer, abort, onEvent },
    listeners,
    emit(event: unknown) {
      for (const l of listeners) l(event)
    },
    mocks: { stop, prompt, steer, abort, onEvent },
  }
}

async function collect(session: PiRuntimeSession, timeout = 500): Promise<unknown[]> {
  const r: unknown[] = []
  const iter = session.messages()
  const t = setTimeout(() => iter.return(), timeout)
  try {
    for await (const o of iter) r.push(o)
  } catch {
  } finally {
    clearTimeout(t)
  }
  return r
}

describe('PiRuntimeSession', () => {
  it('sessionId + pid', () => {
    const { client } = makeMockRpcClient()
    const s = new PiRuntimeSession('s1', client as never, 12345)
    expect(s.sessionId).toBe('s1')
    expect(s.pid).toBe(12345)
  })

  describe('prompt', () => {
    it('idle → rpcClient.prompt() → started-turn', async () => {
      const { client, mocks } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const r = await s.prompt({ text: 'hi' })
      expect(r.disposition).toBe('started-turn')
      expect(mocks.prompt).toHaveBeenCalledWith('hi')
    })

    it('turn-running → rpcClient.steer() → steered-turn', async () => {
      const { client, mocks } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      await s.prompt({ text: 'first' })
      const r = await s.prompt({ text: 'second' })
      expect(r.disposition).toBe('steered-turn')
      expect(mocks.steer).toHaveBeenCalledWith('second')
    })
  })

  describe('messages', () => {
    it('fails the output stream when the Pi CLI exits unexpectedly while idle', async () => {
      const { client } = makeMockRpcClient()
      const cliProcess = Object.assign(new EventEmitter(), { pid: 12345 })
      ;(client as { process: unknown }).process = cliProcess
      const session = new PiRuntimeSession('s1', client as never, 12345)
      const next = session.messages().next()

      cliProcess.emit('exit', 70, null)

      await expect(next).rejects.toThrow('Pi CLI exited unexpectedly')
      await expect(session.prompt({ text: 'after crash' })).resolves.toEqual({
        disposition: 'dropped',
        reason: 'session-dead',
      })
    })

    it('persists an event when conversion throws', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const converterSpy = vi
        .spyOn(piConverter, 'piEventToRuntimeMessages')
        .mockImplementationOnce(() => {
          throw new Error('converter failed')
        })
      const output = s.messages().next()

      emit({ type: 'agent_start' })

      await expect(output).resolves.toMatchObject({
        value: {
          raw: {
            source: 'pi-event-conversion',
            event: { type: 'agent_start' },
            message: 'converter failed',
          },
          normalized: [],
          rawContentType: 'error',
        },
      })
      converterSpy.mockRestore()
      await s.close()
    })

    it('agent_start → system init', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_start' })
      setTimeout(() => s.close(), 30)
      expect((await p).length).toBeGreaterThanOrEqual(1)
    })

    it('agent_settled → terminated', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_settled' })
      setTimeout(() => s.close(), 30)
      const msgs = (await p).flatMap(
        (o) => (o as { normalized: Array<{ type: string }> }).normalized,
      )
      expect(msgs.some((m) => m.type === 'system')).toBe(true)
    })

    it('agent_end 无 normalized 但有 raw', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_end' })
      setTimeout(() => s.close(), 20)
      const msgs = await p
      // agent_end 不产 normalized，但 raw 必须记录（排查/审计）
      expect(msgs.length).toBe(1)
      expect(msgs[0].normalized).toEqual([])
      expect(msgs[0].rawContentType).toBe('durable_event')
    })

    it('text_delta → assistant', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi!' },
      })
      setTimeout(() => s.close(), 20)
      const msgs = (await p).flatMap(
        (o) => (o as { normalized: Array<{ type: string }> }).normalized,
      )
      expect(msgs.some((m) => m.type === 'assistant')).toBe(true)
    })

    it('tool events', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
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
      const msgs = (await p).flatMap(
        (o) => (o as { normalized: Array<{ type: string }> }).normalized,
      )
      expect(msgs.some((m) => m.type === 'assistant')).toBe(true)
      expect(msgs.some((m) => m.type === 'user')).toBe(true)
    })
  })

  describe('interrupt', () => {
    it('rpcClient.abort() with 3s timeout', async () => {
      const { client, mocks } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      await s.interrupt()
      expect(mocks.abort).toHaveBeenCalled()
    })
  })

  describe('close', () => {
    it('rpcClient.stop()', async () => {
      const { client, mocks } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      await s.close()
      expect(mocks.stop).toHaveBeenCalled()
    })

    it('重复 close 一次', async () => {
      const { client, mocks } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      await s.close()
      await s.close()
      expect(mocks.stop).toHaveBeenCalledTimes(1)
    })
  })
})

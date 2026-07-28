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

    it('message_update delta → 无 normalized，raw content 文本载荷压缩（方案B：保留结构）', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'message_update',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '累计思考全文...', thinkingSignature: 'sig-1' },
            { type: 'text', text: '累计正文...' },
          ],
        },
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: 'Hi!',
          partial: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: '累计思考全文...', thinkingSignature: 'sig-1' },
              { type: 'text', text: '累计正文...' },
            ],
          },
        },
      })
      setTimeout(() => s.close(), 20)
      const msgs = await p
      // message_update 不投影 normalized（前端只需完整消息，由 message_end 投影）
      expect(msgs).toHaveLength(1)
      expect(msgs[0]!.normalized).toEqual([])
      expect(msgs[0]!.rawContentType).toBe('durable_event')
      const raw = msgs[0]!.raw as {
        type: string
        message: { role: string; content: Array<Record<string, unknown>> }
        assistantMessageEvent: {
          type: string
          delta: string
          partial: { content: Array<Record<string, unknown>> }
        }
      }
      // 对象结构保留：message 仍是对象（不是被整体替换为字符串）
      expect(raw.message.role).toBe('assistant')
      expect(raw.message.content).toHaveLength(2)
      // content 文本载荷压缩为观测串；block 结构（type/signature）保留
      expect(raw.message.content[0]!.type).toBe('thinking')
      expect(typeof raw.message.content[0]!.thinking).toBe('string')
      expect(raw.message.content[0]!.thinking).toMatch(/compacted/)
      expect(raw.message.content[0]!.thinkingSignature).toBe('sig-1')
      expect(raw.message.content[1]!.type).toBe('text')
      expect(typeof raw.message.content[1]!.text).toBe('string')
      expect(raw.message.content[1]!.text).toMatch(/compacted/)
      // partial 同样压缩 content 文本载荷
      expect(raw.assistantMessageEvent.partial.content[0]!.thinking).toMatch(/compacted/)
      expect(raw.assistantMessageEvent.partial.content[1]!.text).toMatch(/compacted/)
      // 非累计快照字段原样
      expect(raw.type).toBe('message_update')
      expect(raw.assistantMessageEvent.type).toBe('text_delta')
      expect(raw.assistantMessageEvent.delta).toBe('Hi!')
    })

    it('message_end → 完整 normalized（text/thinking block）', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'message_end',
        message: {
          content: [
            { type: 'thinking', thinking: '思考' },
            { type: 'text', text: '回复' },
          ],
        },
      })
      setTimeout(() => s.close(), 20)
      const msgs = (await p).flatMap(
        (o) => (o as { normalized: Array<{ message: { content: unknown[] } }> }).normalized,
      )
      // message_end 投影完整消息：thinking block + text block
      expect(msgs).toHaveLength(2)
      expect(msgs[0]!.message.content[0]).toMatchObject({ type: 'thinking', thinking: '思考' })
      expect(msgs[1]!.message.content[0]).toMatchObject({ type: 'text', text: '回复' })
    })

    it('message_end raw 完整保留（仅 message_update 压缩累计快照）', async () => {
      const { client, emit } = makeMockRpcClient()
      const s = new PiRuntimeSession('s1', client as never, 12345)
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      const fullMessage = { content: [{ type: 'text', text: '完整' }] }
      emit({ type: 'message_end', message: fullMessage })
      setTimeout(() => s.close(), 20)
      const msgs = await p
      const raw = msgs[0]!.raw as { message?: unknown }
      expect(raw.message).toEqual(fullMessage)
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

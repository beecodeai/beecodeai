import { describe, expect, it, vi } from 'vitest'
import * as piConverter from '../../../src/runtime/pi/converter'
import { PiRuntimeSession } from '../../../src/runtime/pi/PiRuntimeSession'

function makeMockAgentSession() {
  const listeners: Array<(event: unknown) => void> = []
  const dispose = vi.fn()
  const prompt = vi.fn().mockResolvedValue(undefined)
  const steer = vi.fn().mockResolvedValue(undefined)
  const abort = vi.fn().mockResolvedValue(undefined)
  const subscribe = vi.fn((listener: (event: unknown) => void) => {
    listeners.push(listener)
    return () => {
      const idx = listeners.indexOf(listener)
      if (idx !== -1) listeners.splice(idx, 1)
    }
  })

  return {
    session: { sessionId: 'runtime-id', dispose, prompt, steer, abort, subscribe },
    listeners,
    emit(event: unknown) {
      for (const l of listeners) l(event)
    },
    mocks: { dispose, prompt, steer, abort, subscribe },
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
  it('exposes the business and runtime session IDs', () => {
    const { session } = makeMockAgentSession()
    const s = new PiRuntimeSession(1, session as never, 'runtime-id')
    expect(s.sessionId).toBe(1)
    expect(s.runtimeSessionId).toBe('runtime-id')
  })

  describe('prompt', () => {
    it('accepts an idle prompt without waiting for the SDK turn to finish', async () => {
      const { session, mocks } = makeMockAgentSession()
      let finishTurn!: () => void
      mocks.prompt.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishTurn = resolve
          }),
      )
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')

      const result = await Promise.race([
        s.prompt({ text: 'slow turn' }),
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 20)),
      ])

      expect(result).toEqual({ disposition: 'started-turn' })
      finishTurn()
      await s.close()
    })

    it('idle → agentSession.prompt() → started-turn', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const r = await s.prompt({ text: 'hi' })
      expect(r.disposition).toBe('started-turn')
      expect(mocks.prompt).toHaveBeenCalledWith('hi')
    })

    it('turn-running → agentSession.steer() → steered-turn', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.prompt({ text: 'first' })
      const r = await s.prompt({ text: 'second' })
      expect(r.disposition).toBe('steered-turn')
      expect(mocks.steer).toHaveBeenCalledWith('second')
    })

    it('keeps steering after turn_end until the agent is fully settled', async () => {
      const { session, mocks, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.prompt({ text: 'first' })

      emit({ type: 'turn_end', message: { stopReason: 'stop' } })
      const result = await s.prompt({ text: 'comment created by the active agent' })

      expect(result).toEqual({ disposition: 'steered-turn' })
      expect(mocks.steer).toHaveBeenCalledWith('comment created by the active agent')
      expect(mocks.prompt).toHaveBeenCalledTimes(1)
    })

    it('starts a new turn after agent_settled', async () => {
      const { session, mocks, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.prompt({ text: 'first' })

      emit({ type: 'agent_settled' })
      const result = await s.prompt({ text: 'next turn' })

      expect(result).toEqual({ disposition: 'started-turn' })
      expect(mocks.prompt).toHaveBeenNthCalledWith(2, 'next turn')
      expect(mocks.steer).not.toHaveBeenCalled()
    })
  })

  describe('messages', () => {
    it('persists an event when conversion throws', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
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

    it('agent_start stays raw without a fabricated init message', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_start' })
      setTimeout(() => s.close(), 30)
      const outputs = await p
      expect(outputs).toHaveLength(1)
      expect(outputs[0]).toMatchObject({ raw: { type: 'agent_start' }, normalized: [] })
    })

    it('idle agent_settled stays raw without a fabricated status message', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({ type: 'agent_settled' })
      setTimeout(() => s.close(), 30)
      const outputs = await p
      expect(outputs).toHaveLength(1)
      expect(outputs[0]).toMatchObject({ raw: { type: 'agent_settled' }, normalized: [] })
    })

    it('emits one business result only when an active run becomes settled', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ text: 'run tools' })

      emit({ type: 'turn_end', message: { stopReason: 'toolUse', usage: { total: 10 } } })
      await expect(iterator.next()).resolves.toMatchObject({
        value: { raw: { type: 'turn_end' }, normalized: [] },
      })

      emit({ type: 'turn_end', message: { stopReason: 'stop', usage: { total: 20 } } })
      await expect(iterator.next()).resolves.toMatchObject({
        value: { raw: { type: 'turn_end' }, normalized: [] },
      })

      emit({ type: 'agent_settled' })
      const settled = await iterator.next()
      expect(settled.value).toMatchObject({
        raw: { type: 'agent_settled' },
        normalized: [
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'stop',
            usage: { total: 20 },
          },
        ],
      })

      await s.close()
      await iterator.return()
    })

    it('uses the final turn error when the active run settles', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ text: 'fail' })
      emit({
        type: 'turn_end',
        message: { stopReason: 'error', errorMessage: 'rate limit', usage: { total: 9 } },
      })
      await iterator.next()

      emit({ type: 'agent_settled' })
      const settled = await iterator.next()
      expect(settled.value).toMatchObject({
        normalized: [
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            result: 'rate limit',
            errors: ['rate limit'],
            usage: { total: 9 },
          },
        ],
      })

      await s.close()
      await iterator.return()
    })

    it('does not carry error or usage into the next run', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const iterator = s.messages()

      await s.prompt({ text: 'first run' })
      emit({
        type: 'turn_end',
        message: { stopReason: 'error', errorMessage: 'first run failed', usage: { total: 17 } },
      })
      await iterator.next()
      emit({ type: 'agent_settled' })
      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          normalized: [
            {
              type: 'result',
              subtype: 'error_during_execution',
              result: 'first run failed',
              usage: { total: 17 },
            },
          ],
        },
      })

      await s.prompt({ text: 'second run' })
      emit({ type: 'agent_settled' })
      const secondSettled = await iterator.next()
      const secondResult = secondSettled.value?.normalized[0] as Record<string, unknown>
      expect(secondResult).toMatchObject({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'completed',
      })
      expect(secondResult.usage).toBeUndefined()
      expect(secondResult).not.toHaveProperty('errors')

      await s.close()
      await iterator.return()
    })

    it('does not carry interrupt state into the next run', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const iterator = s.messages()

      await s.prompt({ text: 'interrupt this run' })
      await s.interrupt()
      emit({ type: 'agent_settled' })
      await expect(iterator.next()).resolves.toMatchObject({
        value: { normalized: [{ type: 'result', terminal_reason: 'aborted_streaming' }] },
      })

      await s.prompt({ text: 'next run' })
      emit({ type: 'agent_settled' })
      const nextSettled = await iterator.next()
      const nextResult = nextSettled.value?.normalized[0] as Record<string, unknown>
      expect(nextResult).toMatchObject({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'completed',
      })
      expect(nextResult).not.toHaveProperty('terminal_reason')

      await s.close()
      await iterator.return()
    })

    it('agent_end 无 normalized 但有 raw', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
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
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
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
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      emit({
        type: 'message_end',
        message: {
          role: 'assistant',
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
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))
      const fullMessage = { role: 'assistant', content: [{ type: 'text', text: '完整' }] }
      emit({ type: 'message_end', message: fullMessage })
      setTimeout(() => s.close(), 20)
      const msgs = await p
      const raw = msgs[0]!.raw as { message?: unknown }
      expect(raw.message).toEqual(fullMessage)
    })

    it('tool events', async () => {
      const { session, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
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
        result: { content: [{ type: 'text', text: 'ok' }] },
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
    it('calls AgentSession.abort()', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.interrupt()
      expect(mocks.abort).toHaveBeenCalled()
    })

    it('emits the canonical interrupted result at agent_settled', async () => {
      const { session, mocks, emit } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ text: 'long turn' })

      await s.interrupt()
      expect(mocks.abort).toHaveBeenCalledOnce()
      emit({
        type: 'turn_end',
        message: { stopReason: 'aborted', errorMessage: 'User aborted' },
      })
      await iterator.next()
      emit({ type: 'agent_settled' })

      await expect(iterator.next()).resolves.toMatchObject({
        value: {
          normalized: [
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            },
          ],
        },
      })

      await s.close()
      await iterator.return()
    })
  })

  describe('close', () => {
    it('unsubscribes and disposes AgentSession', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.close()
      expect(mocks.subscribe).toHaveBeenCalledOnce()
      expect(mocks.dispose).toHaveBeenCalledOnce()
    })

    it('重复 close 一次', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      await s.close()
      await s.close()
      expect(mocks.dispose).toHaveBeenCalledTimes(1)
    })

    it('disposes once when the message iterator exits during close', async () => {
      const { session, mocks } = makeMockAgentSession()
      const s = new PiRuntimeSession(1, session as never, 'runtime-id')
      const collecting = collect(s)
      await new Promise((resolve) => setTimeout(resolve, 10))

      await s.close()
      await collecting

      expect(mocks.dispose).toHaveBeenCalledTimes(1)
    })
  })
})

import { describe, expect, it, vi } from 'vitest'
import * as piConverter from '../../../src/runtime/pi/converter'
import { PiRuntimeSession } from '../../../src/runtime/pi/PiRuntimeSession'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

function makeMockRpcClient() {
  const request =
    vi.fn<(command: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>>()
  request.mockResolvedValue(undefined)
  const close = vi.fn(async () => undefined)
  return { client: { request, close }, request, close }
}

async function collect(session: PiRuntimeSession, timeout = 500): Promise<unknown[]> {
  const r: unknown[] = []
  const iter = session.messages()
  const t = setTimeout(() => iter.return(), timeout)
  try {
    for await (const o of iter) {
      if ((o as { rawContentType?: string }).rawContentType !== 'control_fact') r.push(o)
    }
  } catch {
    // 死亡/关闭时队列以错误收尾，这里只回收已产出内容
  } finally {
    clearTimeout(t)
  }
  return r
}

describe('PiRuntimeSession', () => {
  it('exposes the business and runtime session IDs', () => {
    const { client } = makeMockRpcClient()
    const s = new PiRuntimeSession(1, client as never, 'runtime-id')
    expect(s.sessionId).toBe(1)
    expect(s.runtimeSessionId).toBe('runtime-id')
    void s.close()
  })

  describe('prompt', () => {
    it('accepts an idle prompt without waiting for the RPC turn to finish', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockImplementationOnce(() => new Promise(() => undefined))
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await Promise.race([
        s.prompt({ inputId: crypto.randomUUID(), text: 'slow turn' }),
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 20)),
      ])

      expect(result).toEqual({ disposition: 'accepted' })
      await s.close()
    })

    it('idle → rpc prompt → accepted', async () => {
      const { client, request } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const r = await s.prompt({ inputId: crypto.randomUUID(), text: 'hi' })
      expect(r.disposition).toBe('accepted')
      expect(request).toHaveBeenCalledWith({ type: 'prompt', message: 'hi' })
      await s.close()
    })

    it('turn-running → rpc steer → accepted', async () => {
      const { client, request } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'first' })
      const r = await s.prompt({ inputId: crypto.randomUUID(), text: 'second' })
      expect(r.disposition).toBe('accepted')
      expect(request).toHaveBeenCalledWith({ type: 'steer', message: 'second' })
      await s.close()
    })

    it('keeps steering after turn_end until the agent is fully settled', async () => {
      const { client, request } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'first' })

      s.handleRpcEvent({ type: 'turn_end', message: { stopReason: 'stop' } })
      const result = await s.prompt({
        inputId: crypto.randomUUID(),
        text: 'comment created by the active agent',
      })

      expect(result).toEqual({ disposition: 'accepted' })
      expect(request).toHaveBeenCalledWith({
        type: 'steer',
        message: 'comment created by the active agent',
      })
      expect(request).toHaveBeenCalledTimes(2)
      await s.close()
    })

    it('starts a new turn after agent_settled', async () => {
      const { client, request } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'first' })

      s.handleRpcEvent({ type: 'agent_settled' })
      const result = await s.prompt({ inputId: crypto.randomUUID(), text: 'next turn' })

      expect(result).toEqual({ disposition: 'accepted' })
      expect(request).toHaveBeenNthCalledWith(2, { type: 'prompt', message: 'next turn' })
      await s.close()
    })

    it('marks the session dead when the prompt command is rejected', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockRejectedValueOnce(new Error('rpc process exited'))
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'boom' })
      await new Promise((resolve) => setTimeout(resolve, 10))

      await expect(nextBusinessOutput(s.messages())).rejects.toThrow('rpc process exited')
      await s.close()
    })
  })

  describe('recording gate (RPC history replay)', () => {
    it('drops events before the first prompt so resumed history is not re-recorded', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await new Promise((r) => setTimeout(r, 10))

      // 恢复场景：pi 在启动阶段重放历史消息事件
      s.handleRpcEvent({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: '历史消息' }] },
      })
      s.handleRpcEvent({ type: 'agent_start' })
      s.handleRpcEvent({ type: 'agent_settled' })

      // 首次 prompt 后事件才被记录
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      s.handleRpcEvent({ type: 'agent_start' })
      setTimeout(() => s.close(), 20)

      const outputs = await p
      expect(outputs).toHaveLength(1)
      expect(outputs[0]).toMatchObject({ raw: { type: 'agent_start' }, normalized: [] })
    })
  })

  describe('messages', () => {
    it('persists an event when conversion throws', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      const converterSpy = vi
        .spyOn(piConverter, 'piEventToRuntimeMessages')
        .mockImplementationOnce(() => {
          throw new Error('converter failed')
        })
      const output = nextBusinessOutput(s.messages())

      s.handleRpcEvent({ type: 'agent_start' })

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
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      s.handleRpcEvent({ type: 'agent_start' })
      setTimeout(() => s.close(), 20)
      const outputs = await p
      expect(outputs).toHaveLength(1)
      expect(outputs[0]).toMatchObject({ raw: { type: 'agent_start' }, normalized: [] })
    })

    it('emits one business result only when an active run becomes settled', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run tools' })

      s.handleRpcEvent({
        type: 'turn_end',
        message: { stopReason: 'toolUse', usage: { total: 10 } },
      })
      await expect(nextBusinessOutput(iterator)).resolves.toMatchObject({
        value: { raw: { type: 'turn_end' }, normalized: [] },
      })

      s.handleRpcEvent({ type: 'turn_end', message: { stopReason: 'stop', usage: { total: 20 } } })
      await expect(nextBusinessOutput(iterator)).resolves.toMatchObject({
        value: { raw: { type: 'turn_end' }, normalized: [] },
      })

      s.handleRpcEvent({ type: 'agent_settled' })
      const settled = await nextBusinessOutput(iterator)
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
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ inputId: crypto.randomUUID(), text: 'fail' })
      s.handleRpcEvent({
        type: 'turn_end',
        message: { stopReason: 'error', errorMessage: 'rate limit', usage: { total: 9 } },
      })
      await nextBusinessOutput(iterator)

      s.handleRpcEvent({ type: 'agent_settled' })
      const settled = await nextBusinessOutput(iterator)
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
  })

  describe('interrupt', () => {
    it('sends the rpc abort command', async () => {
      const { client, request } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.prompt({ inputId: crypto.randomUUID(), text: 'long turn' })
      await s.interrupt()
      expect(request).toHaveBeenCalledWith({ type: 'abort' })
      await s.close()
    })

    it('emits the canonical interrupted result at agent_settled', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const iterator = s.messages()
      await s.prompt({ inputId: crypto.randomUUID(), text: 'long turn' })

      await s.interrupt()
      s.handleRpcEvent({
        type: 'turn_end',
        message: { stopReason: 'aborted', errorMessage: 'User aborted' },
      })
      await nextBusinessOutput(iterator)
      s.handleRpcEvent({ type: 'agent_settled' })

      await expect(nextBusinessOutput(iterator)).resolves.toMatchObject({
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

    it('does not carry interrupt state into the next run', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const iterator = s.messages()

      await s.prompt({ inputId: crypto.randomUUID(), text: 'interrupt this run' })
      await s.interrupt()
      s.handleRpcEvent({ type: 'agent_settled' })
      await expect(nextBusinessOutput(iterator)).resolves.toMatchObject({
        value: { normalized: [{ type: 'result', terminal_reason: 'aborted_streaming' }] },
      })

      await s.prompt({ inputId: crypto.randomUUID(), text: 'next run' })
      s.handleRpcEvent({ type: 'agent_settled' })
      const nextSettled = await nextBusinessOutput(iterator)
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
  })

  describe('close', () => {
    it('closes the rpc client', async () => {
      const { client, close } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.close()
      expect(close).toHaveBeenCalledTimes(1)
    })

    it('重复 close 只关闭一次', async () => {
      const { client, close } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.close()
      await s.close()
      expect(close).toHaveBeenCalledTimes(1)
    })

    it('closes once when the message iterator exits during close', async () => {
      const { client, close } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const collecting = collect(s)
      await new Promise((resolve) => setTimeout(resolve, 10))

      await s.close()
      await collecting

      expect(close).toHaveBeenCalledTimes(1)
    })
  })

  describe('process death', () => {
    it('fails the message queue with the exit info and stderr tail', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const failure = nextBusinessOutput(s.messages())

      s.handleRpcExit({ code: 1, signal: null, stderrTail: 'FATAL: bad model\n' })

      const error = await failure.then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('code=1')
      expect((error as Error).message).toContain('FATAL: bad model')
      await s.close()
    })

    it('ignores exit reported after close', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      await s.close()
      s.handleRpcExit({ code: 0, signal: null, stderrTail: '' })
      await expect(nextBusinessOutput(s.messages())).resolves.toMatchObject({ done: true })
    })
  })

  describe('message_update raw compaction', () => {
    it('compresses cumulative payloads while keeping block structure', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      s.handleRpcEvent({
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
      expect(raw.message.role).toBe('assistant')
      expect(raw.message.content).toHaveLength(2)
      expect(raw.message.content[0]!.type).toBe('thinking')
      expect(raw.message.content[0]!.thinking).toMatch(/compacted/)
      expect(raw.message.content[0]!.thinkingSignature).toBe('sig-1')
      expect(raw.message.content[1]!.text).toMatch(/compacted/)
      expect(raw.assistantMessageEvent.partial.content[0]!.thinking).toMatch(/compacted/)
      expect(raw.assistantMessageEvent.delta).toBe('Hi!')
    })

    it('keeps rpc-shaped message_update raw intact when no payload fields exist', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      const rpcEvent = {
        type: 'message_update',
        usage: { totalTokens: 5 },
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
      }
      s.handleRpcEvent(rpcEvent)
      setTimeout(() => s.close(), 20)
      const msgs = await p
      expect(msgs[0]!.raw).toEqual(rpcEvent)
    })
  })

  describe('message_end and tool events', () => {
    it('message_end → complete normalized text/thinking blocks', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      s.handleRpcEvent({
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
      expect(msgs).toHaveLength(2)
      expect(msgs[0]!.message.content[0]).toMatchObject({ type: 'thinking', thinking: '思考' })
      expect(msgs[1]!.message.content[0]).toMatchObject({ type: 'text', text: '回复' })
    })

    it('message_end raw stays intact', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      const fullMessage = { role: 'assistant', content: [{ type: 'text', text: '完整' }] }
      s.handleRpcEvent({ type: 'message_end', message: fullMessage })
      setTimeout(() => s.close(), 20)
      const msgs = await p
      expect((msgs[0]!.raw as { message?: unknown }).message).toEqual(fullMessage)
    })

    it('projects tool_use/tool_result pairs', async () => {
      const { client } = makeMockRpcClient()
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')
      const p = collect(s)
      await s.prompt({ inputId: crypto.randomUUID(), text: 'run' })
      s.handleRpcEvent({
        type: 'tool_execution_start',
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'echo' },
      })
      s.handleRpcEvent({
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

  describe('getContextUsage', () => {
    it('consumes pi get_session_stats contextUsage verbatim', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockResolvedValueOnce({
        contextUsage: { tokens: 263726, contextWindow: 1_000_000, percent: 26.3726 },
      })
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await s.getContextUsage()

      expect(request).toHaveBeenCalledWith({ type: 'get_session_stats' }, 3000)
      expect(result).toEqual({
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: 263726,
          maxTokens: 1_000_000,
          percentage: 26.3726,
          source: 'pi.get_session_stats.contextUsage',
        },
      })
      await s.close()
    })

    it('derives percentage when pi omits it', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockResolvedValueOnce({
        contextUsage: { tokens: 250, contextWindow: 1000 },
      })
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await s.getContextUsage()

      expect(result).toMatchObject({ status: 'available', usage: { percentage: 25 } })
      await s.close()
    })

    it('reports no_data when compaction left tokens null', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockResolvedValueOnce({
        contextUsage: { tokens: null, contextWindow: 1_000_000, percent: null },
      })
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await s.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Pi 尚未报告有效的上下文窗口用量。',
      })
      await s.close()
    })

    it('reports no_data when contextWindow is missing or zero', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockResolvedValueOnce({ contextUsage: { tokens: 1, contextWindow: 0 } })
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await s.getContextUsage()

      expect(result).toMatchObject({ status: 'unavailable', reason: 'no_data' })
      await s.close()
    })

    it('reports no_data when get_session_stats rejects', async () => {
      const { client, request } = makeMockRpcClient()
      request.mockRejectedValueOnce(new Error('pi rpc request timed out after 3000ms'))
      const s = new PiRuntimeSession(1, client as never, 'runtime-id')

      const result = await s.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Pi get_session_stats 调用失败。',
      })
      await s.close()
    })
  })
})

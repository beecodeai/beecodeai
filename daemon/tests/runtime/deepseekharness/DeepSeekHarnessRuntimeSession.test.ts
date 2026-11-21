import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import { DeepSeekHarnessRpcError } from '../../../src/runtime/deepseekharness/rpc'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { RuntimeInterruptFailedError } from '../../../src/runtime/worker/worker-protocol'

type Notification = { method: string; params: Record<string, any> }
type RequestHandler = (
  method: string,
  params: Record<string, any>,
) => Promise<Record<string, unknown>>

function makeProc() {
  const proc = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: { destroy: ReturnType<typeof vi.fn> }
    kill: ReturnType<typeof vi.fn>
  }
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = { destroy: vi.fn() }
  proc.kill = vi.fn(() => {
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return true
  })
  return proc
}

function makeSession(overrides: { request?: RequestHandler; contextWindow?: number } = {}) {
  let notificationHandler: (n: Notification) => void = () => undefined
  let closeHandler: (e: Error | undefined) => void = () => undefined
  const request = vi.fn(
    overrides.request ??
      (async (method: string, params: Record<string, any>) => {
        if (method === 'session/prompt') {
          return { messageId: `m-${String(params.inputId)}`, delivery: params.delivery }
        }
        if (method === 'shutdown') queueMicrotask(() => closeHandler(undefined))
        return {}
      }),
  )
  const client = {
    onNotification(handler: (n: Notification) => void) {
      notificationHandler = handler
    },
    onClose(handler: (e: Error | undefined) => void) {
      closeHandler = handler
    },
    request,
  }
  const proc = makeProc()
  const session = new DeepSeekHarnessRuntimeSession({
    sessionId: 43174,
    runtimeSessionId: 'native-1',
    client: client as never,
    proc: proc as never,
    ...(overrides.contextWindow === undefined ? {} : { contextWindow: overrides.contextWindow }),
  })
  return {
    session,
    request,
    proc,
    emitEvent(event: Record<string, unknown>) {
      notificationHandler({ method: 'session.event', params: { sessionId: 'native-1', event } })
    },
    emitInputConsumed(inputId: string) {
      notificationHandler({ method: 'input.consumed', params: { sessionId: 'native-1', inputId } })
    },
    emitStatus(status: string) {
      notificationHandler({ method: 'session.status', params: { sessionId: 'native-1', status } })
    },
    emitSubagentActivity(childId: string, active: boolean) {
      notificationHandler({
        method: 'subagent.activity',
        params: { sessionId: 'native-1', childId, active },
      })
    },
    closeWith(error?: Error) {
      closeHandler(error)
    },
  }
}

function drain(session: DeepSeekHarnessRuntimeSession) {
  const outputs: RuntimeOutput[] = []
  const done = (async () => {
    for await (const output of session.messages()) outputs.push(output)
  })().catch((error) => error)
  return { outputs, done }
}

function normalized(outputs: RuntimeOutput[]) {
  return outputs.flatMap((output) => output.normalized) as Array<Record<string, any>>
}

describe('DeepSeekHarnessRuntimeSession', () => {
  it('steers an input while the turn is in flight and queues it otherwise', async () => {
    const f = makeSession()
    await f.session.prompt({ inputId: 'syn:1', text: 'synthetic' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'queue' }),
    )
    await f.session.prompt({ inputId: 'evt:1', text: 'first' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'queue' }),
    )
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    await f.session.prompt({ inputId: 'syn:2', text: 'synthetic mid-turn' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'steer' }),
    )
    await f.session.prompt({ inputId: 'evt:2', text: 'comment' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'steer' }),
    )
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await f.session.prompt({ inputId: 'evt:3', text: 'after' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'queue' }),
    )
  })

  it('projects turn, assistant, tool and terminal events in order', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitInputConsumed('evt:1')
    f.emitEvent({ type: 'step/start', data: { turn: 1, step: 1 } })
    f.emitEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: 'think' },
            { type: 'text', text: 'answer' },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    })
    f.emitEvent({
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
    })
    f.emitEvent({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
            },
          ],
        },
      },
    })
    f.emitEvent({ type: 'step/end', data: { turn: 1, step: 1 } })
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    await vi.waitFor(() => {
      expect(normalized(outputs).some((message) => message.type === 'result')).toBe(true)
    })
    const serialized = JSON.stringify(outputs)
    expect(serialized).toContain('TurnStarted')
    expect(serialized).toContain('InputConsumed')
    expect(serialized).toContain('think')
    expect(serialized).toContain('answer')
    expect(serialized).toContain('c1')
    expect(serialized).toContain('ok')
    // step/turn 边界只落 raw 诊断事实，不再产 normalized 系统消息
    expect(serialized).not.toContain('dsh_step_started')
    expect(serialized).not.toContain('dsh_step_ended')
    expect(serialized).not.toContain('dsh_turn_started')
    expect(serialized).not.toContain('dsh_turn_ended')
    const raw = outputs.map((output) => output.raw) as Array<Record<string, any>>
    expect(raw).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'TurnStarted' }),
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:1' }),
        expect.objectContaining({ type: 'step/start' }),
        expect.objectContaining({ type: 'step/end' }),
        expect.objectContaining({ type: 'turn/start' }),
        expect.objectContaining({ type: 'turn/end' }),
      ]),
    )
    await f.session.close()
    await done
  })

  it('projects a v4 tool result with its text body', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'c1',
          isError: false,
          content: [{ type: 'text', text: 'v4-body' }],
        },
      },
    })
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await vi.waitFor(() => {
      expect(normalized(outputs).some((message) => message.type === 'user')).toBe(true)
    })
    const toolResult = normalized(outputs)
      .flatMap((message) =>
        Array.isArray(message.message?.content) ? message.message.content : [],
      )
      .find((block) => block.type === 'tool_result')
    expect(toolResult).toMatchObject({ tool_use_id: 'c1', content: 'v4-body', is_error: false })
    await f.session.close()
    await done
  })

  it('drives a turn lifecycle for an autonomous turn with no prompt', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'autonomous' }] } },
    })
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    await vi.waitFor(() => {
      expect(normalized(outputs).some((message) => message.type === 'result')).toBe(true)
    })
    expect(JSON.stringify(outputs)).toContain('autonomous')
    expect(outputs.map((output) => output.raw)).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'TurnStarted' })]),
    )
    await f.session.close()
    await done
  })

  it('cancels the in-flight turn and keeps the session usable', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'long' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    // InputConsumed 在 prompt 受理处即产，中断不依赖后续 user/message。
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:1' }),
      )
    })
    const interrupting = f.session.interrupt()
    await vi.waitFor(() => {
      expect(f.request).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-1' })
    })
    f.emitEvent({
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    await interrupting
    await vi.waitFor(() => {
      expect(
        normalized(outputs).some((message) => message.terminal_reason === 'aborted_streaming'),
      ).toBe(true)
    })
    await expect(f.session.prompt({ inputId: 'evt:2', text: 'next' })).resolves.toEqual({
      disposition: 'accepted',
    })
    f.emitEvent({ type: 'turn/start', data: { turn: 2 } })
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:2' }),
      )
    })
    await f.session.close()
    await done
  })

  it('emits one fact per transition even when the first and last subagent ids differ', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)

    // 插件只在跃迁时通知：true 带首个启动的子代理 id，false 带最后结束的子代理 id。
    f.emitSubagentActivity('child-first', true)
    f.emitSubagentActivity('child-first', true) // 重复 true 不重复产事实
    f.emitSubagentActivity('child-last', false)
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toEqual([
        { type: 'SubagentActivityChanged', active: true },
        { type: 'SubagentActivityChanged', active: false },
      ])
    })

    f.emitSubagentActivity('child-last', false) // 重复 false 不重复产事实
    expect(outputs).toHaveLength(2)

    await f.session.close()
    await done
  })

  it('emits one JobActivityChanged fact per job-activity transition and keeps the raw events', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)

    f.emitEvent({ type: 'job/registered', data: { jobId: 'job-a' } })
    f.emitEvent({ type: 'job/registered', data: { jobId: 'job-a' } }) // duplicate registered
    f.emitEvent({ type: 'job/registered', data: { jobId: 'job-b' } }) // second job: no transition
    f.emitEvent({ type: 'job/settled', data: { jobId: 'job-a' } }) // still one job active
    f.emitEvent({ type: 'job/settled', data: { jobId: 'job-b' } }) // last job settles
    f.emitEvent({ type: 'job/settled', data: { jobId: 'job-b' } }) // duplicate settled

    await vi.waitFor(() => {
      const facts = outputs
        .map((output) => output.raw as { type?: string; active?: boolean })
        .filter((raw) => raw?.type === 'JobActivityChanged')
      expect(facts).toEqual([
        { type: 'JobActivityChanged', active: true },
        { type: 'JobActivityChanged', active: false },
      ])
    })
    // job 事件同时保留 raw，不丢会话日志。
    expect(outputs.map((output) => output.raw)).toContainEqual({
      type: 'job/registered',
      data: { jobId: 'job-a' },
    })

    await f.session.close()
    await done
  })

  it('cancels background jobs when no turn is active, without waiting for a turn end', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)

    f.emitEvent({ type: 'job/registered', data: { jobId: 'job-a' } })
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual({
        type: 'JobActivityChanged',
        active: true,
      })
    })

    // 本轮已结束，只剩后台命令：没有 turn 终态可等，中断必须立即返回并发出 session/cancel。
    await expect(f.session.interrupt()).resolves.toEqual({ settled: true })
    expect(f.request).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-1' })

    // DSH 只结束 turn、不再补 job/settled 时，中断返回前同步收口，避免会话停在后台任务。
    expect(outputs.map((output) => output.raw)).toContainEqual({
      type: 'JobActivityChanged',
      active: false,
    })

    await f.session.close()
    await done
  })

  it('cancels background subagents when no turn is active, without waiting for a turn end', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'delegate' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    f.emitSubagentActivity('child-a', true)
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'SubagentActivityChanged', active: true }),
      )
    })

    // 本轮已结束：没有 turn 终态可等，中断必须立即返回并发出 session/cancel。
    await expect(f.session.interrupt()).resolves.toEqual({ settled: true })
    expect(f.request).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-1' })

    // 取消不影响之后的子代理结束事实。
    f.emitSubagentActivity('child-a', false)
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'SubagentActivityChanged', active: false }),
      )
    })

    await f.session.close()
    await done
  })

  it('keeps interrupt a no-op when idle with no background subagent', async () => {
    const f = makeSession()
    const { done } = drain(f.session)

    await expect(f.session.interrupt()).resolves.toEqual({ settled: true })
    expect(f.request).not.toHaveBeenCalledWith('session/cancel', expect.anything())

    await f.session.close()
    await done
  })

  it('consumes a queued input at acceptance, without waiting for turn/start or user/message', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    const result = await f.session.prompt({ inputId: 'evt:1', text: 'long' })
    expect(result).toEqual({ disposition: 'accepted' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'queue' }),
    )
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:1' }),
      )
    })
    // A later user/message or input.consumed notification must not produce a second fact.
    f.emitInputConsumed('evt:1')
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    await f.session.close()
    await done
    const consumed = outputs
      .map((output) => output.raw)
      .filter((raw) => (raw as { type?: string }).type === 'InputConsumed')
    expect(consumed).toHaveLength(1)
    expect(consumed[0]).toMatchObject({ inputId: 'evt:1' })
  })

  it('consumes a steered input at acceptance, without waiting for user/message', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'first' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    await f.session.prompt({ inputId: 'evt:2', text: 'steer' })
    expect(f.request).toHaveBeenLastCalledWith(
      'session/prompt',
      expect.objectContaining({ delivery: 'steer' }),
    )
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:2' }),
      )
    })
    await f.session.close()
    await done
  })

  it('consumes at acceptance even when the plugin falls back from steer to queue', async () => {
    // 插件在 steer 竞态下会 followup 并返回 delivery:'queue'；受理点已 durable splice，
    // 同样在 prompt 成功即回执（见 app-plugin.ts 的 steer→followup fallback）。
    const f = makeSession({
      request: async () => ({ messageId: 'm-1', delivery: 'queue' }),
    })
    const { outputs, done } = drain(f.session)
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    await f.session.prompt({ inputId: 'evt:7', text: 'race-fallback' })
    await vi.waitFor(() => {
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:7' }),
      )
    })
    await f.session.close()
    await done
  })

  it('settles an in-flight interrupt when the process dies before turn/end', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'long' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    const interrupting = f.session.interrupt()
    await vi.waitFor(() => {
      expect(f.request).toHaveBeenCalledWith('session/cancel', { sessionId: 'native-1' })
    })
    f.closeWith(new Error('dsh died'))
    await expect(interrupting).resolves.toEqual({ settled: true })
    await done
    expect(outputs.length).toBeGreaterThan(0)
  })

  it('surfaces the stable error code in the turn error result', async () => {
    // 错误码透传：管理员靠 REQUEST_EXTENSION 等稳定错误码判断问题类别（43867）。
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({ type: 'step/start', data: { turn: 1, step: 1 } })
    f.emitEvent({
      type: 'turn/end',
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: {
            message: 'DeepSeek request extension preparation failed',
            code: 'REQUEST_EXTENSION',
          },
        },
      },
    })
    await vi.waitFor(() => {
      const results = normalized(outputs).filter(
        (message) => message.type === 'result' && message.is_error === true,
      )
      expect(
        results.some(
          (message) =>
            message.result === 'DeepSeek request extension preparation failed (REQUEST_EXTENSION)',
        ),
      ).toBe(true)
    })
    await f.session.close()
    await done
  })

  it('collects an aborted terminal when cancel settles without turn/end', async () => {
    vi.useFakeTimers()
    try {
      const f = makeSession()
      const { outputs } = drain(f.session)
      await f.session.prompt({ inputId: 'evt:1', text: 'long' })
      f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
      const interrupting = f.session.interrupt()
      await vi.advanceTimersByTimeAsync(4_000)
      await expect(interrupting).resolves.toEqual({ settled: true })
      await Promise.resolve()
      expect(
        normalized(outputs).some((message) => message.terminal_reason === 'aborted_streaming'),
      ).toBe(true)
      expect(outputs.map((output) => output.raw)).toContainEqual(
        expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:1' }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed when session/cancel rejects', async () => {
    const f = makeSession({
      request: async (method) => {
        if (method === 'session/cancel')
          throw new DeepSeekHarnessRpcError(-32000, 'cancel rejected')
        if (method === 'session/prompt') return { messageId: 'm-1' }
        return {}
      },
    })
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'long' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    await expect(f.session.interrupt()).rejects.toBeInstanceOf(RuntimeInterruptFailedError)
    await expect(done).resolves.toBeInstanceOf(RuntimeInterruptFailedError)
    expect(normalized(outputs)).toContainEqual(expect.objectContaining({ status: 'process_died' }))
  })

  it('surfaces an unexpected process death', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    f.closeWith(new Error('dsh died'))
    await expect(done).resolves.toMatchObject({ message: 'dsh died' })
    expect(normalized(outputs)).toContainEqual(expect.objectContaining({ status: 'process_died' }))
  })

  it('reports context usage from durable usage and the resolved window', async () => {
    const f = makeSession({ contextWindow: 1_000 })
    f.emitEvent({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { content: [] },
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    })
    await expect(f.session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 150, maxTokens: 1_000 },
    })
  })

  it('returns failed and emits no InputConsumed when session/prompt returns no messageId', async () => {
    const f = makeSession({ request: async () => ({}) })
    const { outputs, done } = drain(f.session)
    await expect(f.session.prompt({ inputId: 'evt:1', text: 'x' })).resolves.toEqual({
      disposition: 'failed',
      reason: expect.any(String),
    })
    await f.session.close()
    await done
    expect(
      outputs
        .map((output) => output.raw)
        .some((raw) => (raw as { type?: string }).type === 'InputConsumed'),
    ).toBe(false)
  })

  it('drops inputs after the process is gone', async () => {
    const f = makeSession()
    f.closeWith(new Error('gone'))
    await expect(f.session.prompt({ inputId: 'evt:9', text: 'x' })).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('keeps terminal result copy Chinese and leaves the success headline to the App', async () => {
    const failed = makeSession()
    const failedRun = drain(failed.session)
    await failed.session.prompt({ inputId: 'evt:1', text: 'hi' })
    failed.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    failed.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } } })
    await vi.waitFor(() => {
      expect(normalized(failedRun.outputs).some((message) => message.type === 'result')).toBe(true)
    })
    expect(
      normalized(failedRun.outputs)
        .filter((message) => message.type === 'result')
        .map((message) => message.result),
    ).toContain('DeepSeek Harness 达到输出 token 上限')
    await failed.session.close()
    await failedRun.done

    const completed = makeSession()
    const completedRun = drain(completed.session)
    await completed.session.prompt({ inputId: 'evt:1', text: 'hi' })
    completed.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    completed.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await vi.waitFor(() => {
      expect(normalized(completedRun.outputs).some((message) => message.type === 'result')).toBe(
        true,
      )
    })
    expect(
      normalized(completedRun.outputs).find((message) => message.type === 'result')?.result,
    ).toBe('')
    await completed.session.close()
    await completedRun.done
  })
})

describe('DeepSeekHarnessRuntimeSession compaction / raw completeness', () => {
  it('projects a successful compaction/end as one context_compaction while keeping raw', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({ type: 'compaction/start', data: { compactionId: 'c1', turn: 1 } })
    f.emitEvent({
      type: 'compaction/summary',
      data: { compactionId: 'c1', summary: [{ type: 'text', text: 'sum' }] },
    })
    f.emitEvent({ type: 'compaction/end', data: { compactionId: 'c1', turn: 1 } })
    f.emitEvent({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await new Promise((resolve) => setTimeout(resolve, 5))

    const markers = normalized(outputs).filter((m) => m.subtype === 'context_compaction')
    expect(markers).toHaveLength(1)
    const rawTypes = outputs.map((o) => (o.raw as Record<string, any>)?.type)
    expect(rawTypes).toEqual(
      expect.arrayContaining(['compaction/start', 'compaction/summary', 'compaction/end']),
    )
    await f.session.close()
    await done
  })

  it('records a failed compaction/end as raw only', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'turn/start', data: { turn: 1 } })
    f.emitEvent({ type: 'compaction/end', data: { compactionId: 'c2', turn: 1, error: 'boom' } })
    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(normalized(outputs).some((m) => m.subtype === 'context_compaction')).toBe(false)
    expect(outputs.map((o) => (o.raw as Record<string, any>)?.type)).toContain('compaction/end')
    await f.session.close()
    await done
  })

  it('records request/context and unknown events as raw only', async () => {
    const f = makeSession()
    const { outputs, done } = drain(f.session)
    await f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    f.emitEvent({ type: 'request/context', data: { contextWindow: 700000 } })
    f.emitEvent({ type: 'approval/asked', data: { id: 'a1' } })
    await new Promise((resolve) => setTimeout(resolve, 5))

    const rawTypes = outputs.map((o) => (o.raw as Record<string, any>)?.type)
    expect(rawTypes).toEqual(expect.arrayContaining(['request/context', 'approval/asked']))
    expect(normalized(outputs)).toHaveLength(0)
    await f.session.close()
    await done
  })

  it('accepts the prompt when the acceptance fact lands before a slow reply', async () => {
    const f = makeSession({
      request: async (method: string) => {
        if (method === 'session/prompt') {
          // 回包故意慢：受理事实先到就应当直接判受理，不等回包。
          await new Promise((resolve) => setTimeout(resolve, 5_000))
          return { messageId: 'late' }
        }
        return {}
      },
    })
    const startedAt = Date.now()
    const prompting = f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    f.emitInputConsumed('evt:1')

    await expect(prompting).resolves.toEqual({ disposition: 'accepted' })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    await f.session.close()
  })

  it('fails the prompt only when neither the reply nor the acceptance fact arrives', async () => {
    vi.useFakeTimers()
    const f = makeSession({
      request: async (method: string) => {
        if (method === 'session/prompt')
          return new Promise<Record<string, unknown>>(() => undefined)
        return {}
      },
    })
    const prompting = f.session.prompt({ inputId: 'evt:1', text: 'hi' })
    const rejection = expect(prompting).resolves.toMatchObject({
      disposition: 'failed',
      reason: 'DeepSeek Harness session/prompt 超时（3000ms）',
    })
    await vi.advanceTimersByTimeAsync(3_000)
    await rejection
    vi.useRealTimers()
  })
})

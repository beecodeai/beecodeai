import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { SessionUpdateHandler } from '../../../src/runtime/goose/client-connection'
import { GooseRuntimeSession } from '../../../src/runtime/goose/GooseRuntimeSession'
import {
  GOOSE_ACP_REQUEST_TIMEOUT_MS,
  GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS,
} from '../../../src/runtime/goose/process-cleanup'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import {
  RUNTIME_INTERRUPT_FAILED_MESSAGE,
  RuntimeInterruptFailedError,
} from '../../../src/runtime/worker/worker-protocol'

function makeSession(
  overrides: {
    closeSession?: ReturnType<typeof vi.fn>
    cancel?: ReturnType<typeof vi.fn>
    emitExitOnKill?: boolean
    kill?: ReturnType<typeof vi.fn>
    prompt?: ReturnType<typeof vi.fn>
  } = {},
) {
  let updateHandler: SessionUpdateHandler = () => undefined
  const proc = new EventEmitter() as EventEmitter & {
    kill: ReturnType<typeof vi.fn>
    off: ReturnType<typeof vi.fn>
    exitCode: number | null
    stdin: { destroy: ReturnType<typeof vi.fn> }
  }
  proc.exitCode = null
  proc.stdin = { destroy: vi.fn() }
  const onKill = overrides.kill ?? vi.fn(() => true)
  proc.kill = vi.fn(() => {
    const result = onKill()
    if (overrides.emitExitOnKill !== false) {
      proc.exitCode = 0
      proc.emit('exit', 0, null)
    }
    return result
  })
  proc.off = vi.fn()
  const conn = {
    closeSession: overrides.closeSession ?? vi.fn().mockResolvedValue(undefined),
    cancel: overrides.cancel ?? vi.fn().mockResolvedValue(undefined),
    prompt: overrides.prompt ?? vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    signal: new AbortController().signal,
  }
  const session = new GooseRuntimeSession({
    sessionId: 585616,
    runtimeSessionId: 'goose-session',
    extSessionId: 'goose-session',
    conn: conn as never,
    proc: proc as never,
    onUpdate: (handler: SessionUpdateHandler) => {
      updateHandler = handler
    },
  })
  return {
    session,
    conn,
    proc,
    emitUpdate(update: Record<string, unknown>) {
      updateHandler(update)
    },
  }
}

/** 框架生命周期信号（TurnStarted / InputConsumed）不参与 Runtime L1 断言。 */
function isLifecycleSignal(output: RuntimeOutput): boolean {
  if (output.rawContentType !== 'control_fact') return false
  const raw = output.raw as { type?: unknown } | null
  return raw?.type === 'TurnStarted' || raw?.type === 'InputConsumed'
}

async function nextOutput(
  iterator: AsyncIterator<RuntimeOutput>,
): Promise<IteratorResult<RuntimeOutput>> {
  for (;;) {
    const result = await iterator.next()
    if (result.done || !isLifecycleSignal(result.value)) return result
  }
}

function withoutTurnMarkers(outputs: RuntimeOutput[]): RuntimeOutput[] {
  return outputs.filter((output) => !isLifecycleSignal(output))
}

describe('GooseRuntimeSession close', () => {
  it('persists non-final tool updates as durable raw facts', async () => {
    const fixture = makeSession()
    fixture.conn.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            fixture.emitUpdate({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-running',
              status: 'in_progress',
              content: [{ type: 'content', content: { type: 'text', text: 'partial output' } }],
            })
            resolve({ stopReason: 'end_turn' })
          })
        }),
    )
    const messages = fixture.session.messages()[Symbol.asyncIterator]()
    const first = nextOutput(messages)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'run tool' })

    await expect(first).resolves.toMatchObject({
      value: {
        rawContentType: 'durable_event',
        normalized: [],
        raw: expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-running',
          status: 'in_progress',
        }),
      },
    })
    await fixture.session.close()
  })

  it('keeps final tool updates as durable events when prompt completion flushes them', async () => {
    const fixture = makeSession()
    fixture.conn.prompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            fixture.emitUpdate({
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-final',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: 'final output' } }],
            })
            resolve({ stopReason: 'end_turn' })
          })
        }),
    )
    const messages = fixture.session.messages()[Symbol.asyncIterator]()
    const first = nextOutput(messages)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'run tool' })

    await expect(first).resolves.toMatchObject({
      value: {
        rawContentType: 'durable_event',
        normalized: [
          expect.objectContaining({
            message: expect.objectContaining({
              content: [expect.objectContaining({ type: 'tool_result', content: 'final output' })],
            }),
          }),
        ],
      },
    })
    await fixture.session.close()
  })

  it('L1 fixture: maps one ACP turn to canonical text, paired tools, and one terminal', async () => {
    let emitUpdate: (update: Record<string, unknown>) => void = () => undefined
    const prompt = vi.fn().mockImplementation(async () => {
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        _meta: { goose: { messageId: 'msg-1' } },
        content: { type: 'text', text: 'hello ' },
      })
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        _meta: { goose: { messageId: 'msg-1' } },
        content: { type: 'text', text: 'world' },
      })
      emitUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read file',
        rawInput: { path: 'README.md' },
      })
      emitUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: 'contents',
      })
      return { stopReason: 'end_turn' }
    })
    const fixture = makeSession({ prompt })
    emitUpdate = fixture.emitUpdate
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
      outputs.splice(0, outputs.length, ...withoutTurnMarkers(outputs))
    })()

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'inspect the file' })
    await vi.waitFor(() => {
      const terminals = outputs
        .flatMap((output) => output.normalized)
        .filter((message) => message.type === 'result')
      expect(terminals).toHaveLength(1)
    })
    await fixture.session.close()
    await consumer

    expect(outputs.filter((output) => output.rawContentType === 'delta_chunk')).toHaveLength(2)
    expect(outputs.map((output) => output.raw)).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        _meta: { goose: { messageId: 'msg-1' } },
        content: { type: 'text', text: 'hello ' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        _meta: { goose: { messageId: 'msg-1' } },
        content: { type: 'text', text: 'world' },
      },
      {
        type: 'aggregated_text',
        kind: 'text',
        messageId: 'msg-1',
        chunkCount: 2,
        reason: 'non_delta_flush',
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read file',
        rawInput: { path: 'README.md' },
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: 'contents',
      },
      expect.objectContaining({ type: 'result', subtype: 'success' }),
    ])
    const normalized = outputs.flatMap((output) => output.normalized)
    expect(normalized).toEqual([
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hello world' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tool-1', name: 'Read file', input: { path: 'README.md' } },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-1',
              content: 'contents',
              is_error: false,
            },
          ],
        },
        parent_tool_use_id: null,
      },
      expect.objectContaining({ type: 'result', subtype: 'success', is_error: false }),
    ])
  })

  it('waits for ACP close before killing Goose', async () => {
    const order: string[] = []
    const { session, conn, proc } = makeSession({
      closeSession: vi.fn(async () => {
        order.push('acp-close')
      }),
      kill: vi.fn(() => {
        order.push('kill')
        return true
      }),
    })

    await session.close()

    expect(conn.closeSession).toHaveBeenCalledWith({ sessionId: 'goose-session' })
    expect(proc.stdin.destroy).toHaveBeenCalledOnce()
    expect(proc.kill).toHaveBeenCalledOnce()
    expect(order).toEqual(['acp-close', 'kill'])
  })

  it('does not let the output consumer terminate Goose before an active ACP close settles', async () => {
    let settleAcpClose!: () => void
    const acpClose = new Promise<void>((resolve) => {
      settleAcpClose = resolve
    })
    const { session, proc } = makeSession({
      closeSession: vi.fn(() => acpClose),
    })
    const consumer = session.messages()[Symbol.asyncIterator]()
    const consumerNext = consumer.next()
    await new Promise<void>((resolve) => setImmediate(resolve))

    const closing = session.close()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(proc.kill).not.toHaveBeenCalled()

    settleAcpClose()
    await closing
    await expect(consumerNext).resolves.toMatchObject({ done: true })
    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('shares one ACP close transaction between concurrent close callers', async () => {
    let settleAcpClose!: () => void
    const acpClose = new Promise<void>((resolve) => {
      settleAcpClose = resolve
    })
    const { session, conn, proc } = makeSession({
      closeSession: vi.fn(() => acpClose),
    })

    const first = session.close()
    const second = session.close()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(conn.closeSession).toHaveBeenCalledOnce()

    settleAcpClose()
    await Promise.all([first, second])
    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('still releases Goose when ACP close fails, then exposes the failure', async () => {
    const acpError = new Error('ACP close failed')
    const { session, proc } = makeSession({
      closeSession: vi.fn().mockRejectedValue(acpError),
    })

    await expect(session.close()).rejects.toBe(acpError)

    expect(proc.kill).toHaveBeenCalledOnce()
  })

  it('times out an unresponsive ACP close but still releases Goose', async () => {
    vi.useFakeTimers()
    try {
      const { session, proc } = makeSession({
        closeSession: vi.fn(() => new Promise<void>(() => undefined)),
      })

      const closing = session.close()
      const closeFailure = expect(closing).rejects.toThrow('session/close timed out')
      await vi.advanceTimersByTimeAsync(GOOSE_ACP_REQUEST_TIMEOUT_MS)

      await closeFailure
      expect(proc.kill).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the ACP cancel notification for the active turn', async () => {
    let settlePrompt!: (result: { stopReason: string }) => void
    const { session, conn } = makeSession({
      prompt: vi.fn(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            settlePrompt = resolve
          }),
      ),
    })
    const consumerNext = nextOutput(session.messages())
    await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
    await vi.waitFor(() => expect(conn.prompt).toHaveBeenCalledOnce())

    const interrupting = session.interrupt()
    await vi.waitFor(() => expect(conn.cancel).toHaveBeenCalledOnce())
    expect(conn.cancel).toHaveBeenCalledWith({ sessionId: 'goose-session' })
    settlePrompt({ stopReason: 'cancelled' })
    await interrupting
    await session.close()
    await consumerNext
  })

  it('waits for the cancelled prompt to settle before starting the next turn', async () => {
    let settleFirst!: (result: { stopReason: string }) => void
    const firstPrompt = new Promise<{ stopReason: string }>((resolve) => {
      settleFirst = resolve
    })
    const prompt = vi
      .fn()
      .mockImplementationOnce(() => firstPrompt)
      .mockResolvedValueOnce({ stopReason: 'end_turn' })
    const { session, conn } = makeSession({ prompt })
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    const interrupting = session.interrupt()
    await vi.waitFor(() => expect(conn.cancel).toHaveBeenCalledOnce())
    await session.prompt({ inputId: crypto.randomUUID(), text: 'continue after interrupt' })

    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(outputs.flatMap((output) => output.normalized)).not.toContainEqual(
      expect.objectContaining({ terminal_reason: 'aborted_streaming' }),
    )

    settleFirst({ stopReason: 'cancelled' })
    await interrupting
    await vi.waitFor(() => {
      expect(prompt).toHaveBeenCalledTimes(2)
      const interrupted = outputs
        .flatMap((output) => output.normalized)
        .filter(
          (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
        )
      expect(interrupted).toHaveLength(1)
      const successes = outputs
        .flatMap((output) => output.normalized)
        .filter(
          (message) =>
            message.type === 'result' &&
            message.subtype === 'success' &&
            message.terminal_reason === undefined,
        )
      expect(successes).toHaveLength(1)
    })

    expect(conn.cancel).toHaveBeenCalledOnce()
    await session.close()
    await consumer
  })

  it('bounds an unresponsive ACP cancel rather than hanging interrupt', async () => {
    vi.useFakeTimers()
    try {
      const { session, proc } = makeSession({
        cancel: vi.fn(() => new Promise<void>(() => undefined)),
        prompt: vi.fn(() => new Promise(() => undefined)),
      })
      const consumerNext = nextOutput(session.messages())
      await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
      await vi.advanceTimersByTimeAsync(0)
      const interrupting = session.interrupt()
      const interruptFailure = expect(interrupting).rejects.toMatchObject({
        name: 'RuntimeInterruptFailedError',
        message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
      })
      await vi.advanceTimersByTimeAsync(GOOSE_ACP_REQUEST_TIMEOUT_MS)
      await interruptFailure
      expect(proc.kill).toHaveBeenCalledOnce()
      await consumerNext
    } finally {
      vi.useRealTimers()
    }
  })

  it('terminates Goose when a cancelled prompt does not settle', async () => {
    vi.useFakeTimers()
    try {
      let rejectPrompt!: (error: Error) => void
      const prompt = vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectPrompt = reject
          }),
      )
      const outputs: RuntimeOutput[] = []
      const { session, proc } = makeSession({
        prompt,
        emitExitOnKill: false,
        kill: vi.fn(() => {
          setTimeout(() => {
            proc.exitCode = 0
            proc.emit('exit', 0, null)
            setTimeout(() => rejectPrompt(new Error('ACP connection closed')), 30)
          }, 50)
          return true
        }),
      })
      const consumer = (async () => {
        try {
          for await (const output of session.messages()) outputs.push(output)
        } catch {
          // Process termination is the intended fail-closed outcome.
        }
      })()

      await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
      await vi.advanceTimersByTimeAsync(0)
      const interrupting = session.interrupt()
      const interruptFailure = expect(interrupting).rejects.toBeInstanceOf(
        RuntimeInterruptFailedError,
      )
      await vi.advanceTimersByTimeAsync(0)
      await session.prompt({
        inputId: crypto.randomUUID(),
        text: 'must not overlap the cancelled turn',
      })
      await vi.advanceTimersByTimeAsync(GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS)
      await vi.advanceTimersByTimeAsync(80)
      await interruptFailure
      await vi.runAllTimersAsync()
      await consumer

      expect(proc.kill).toHaveBeenCalledOnce()
      expect(prompt).toHaveBeenCalledOnce()
      const normalized = outputs.flatMap((output) => output.normalized)
      expect(
        normalized.filter(
          (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
        ),
      ).toHaveLength(1)
      const interruptedIndex = normalized.findIndex(
        (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
      )
      const terminatedIndex = normalized.findIndex((message) => message.status === 'process_died')
      expect(interruptedIndex).toBeGreaterThanOrEqual(0)
      expect(terminatedIndex).toBeGreaterThan(interruptedIndex)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed without fabricating an aborted turn when the killed prompt never settles', async () => {
    vi.useFakeTimers()
    try {
      const outputs: RuntimeOutput[] = []
      const { session, proc } = makeSession({
        prompt: vi.fn(() => new Promise(() => undefined)),
      })
      const consumerFailure = (async () => {
        for await (const output of session.messages()) outputs.push(output)
      })().catch((error) => error)

      await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
      await vi.advanceTimersByTimeAsync(0)
      const interrupting = session.interrupt().catch((error) => error)
      await vi.advanceTimersByTimeAsync(GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS)
      await expect(interrupting).resolves.toMatchObject({
        name: 'RuntimeInterruptFailedError',
        message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
      })
      await vi.advanceTimersByTimeAsync(GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS)
      await expect(consumerFailure).resolves.toMatchObject({
        name: 'RuntimeInterruptFailedError',
        message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
      })

      expect(proc.kill).toHaveBeenCalledOnce()
      expect(outputs.flatMap((output) => output.normalized)).toEqual([
        expect.objectContaining({ status: 'process_died' }),
      ])
      await expect(
        session.prompt({ inputId: crypto.randomUUID(), text: 'must be rejected' }),
      ).resolves.toEqual({
        disposition: 'dropped',
        reason: 'session-dead',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not terminate Goose when the cancelled prompt settles before the deadline', async () => {
    vi.useFakeTimers()
    try {
      let settlePrompt!: (result: { stopReason: string }) => void
      const { session, proc } = makeSession({
        prompt: vi.fn(
          () =>
            new Promise<{ stopReason: string }>((resolve) => {
              settlePrompt = resolve
            }),
        ),
      })
      const consumer = nextOutput(session.messages())
      await session.prompt({ inputId: crypto.randomUUID(), text: 'long-running turn' })
      await vi.advanceTimersByTimeAsync(0)

      const interrupting = session.interrupt()
      await vi.advanceTimersByTimeAsync(GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS - 1)
      settlePrompt({ stopReason: 'cancelled' })
      await vi.advanceTimersByTimeAsync(1)

      await expect(interrupting).resolves.toBeUndefined()
      expect(proc.kill).not.toHaveBeenCalled()
      await session.close()
      await consumer
    } finally {
      vi.useRealTimers()
    }
  })

  it('turns an unexpected Goose process exit into a consumer failure after preserving termination output', async () => {
    const { session, proc } = makeSession()
    const messages = session.messages()[Symbol.asyncIterator]()
    const first = nextOutput(messages)
    await new Promise<void>((resolve) => setImmediate(resolve))

    proc.emit('exit', 137, 'SIGKILL')

    await expect(first).resolves.toMatchObject({
      value: { normalized: [expect.objectContaining({ status: 'process_died' })] },
    })
    await expect(messages.next()).rejects.toThrow('Goose ACP process terminated unexpectedly')
  })

  it('drops input after close instead of acknowledging an undeliverable ACP prompt', async () => {
    const { session } = makeSession()
    await session.close()
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'late input' }),
    ).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('drops a prompt that was waiting on a full inbox when close wins the race', async () => {
    const { session } = makeSession()
    for (let index = 0; index < 64; index++) {
      await session.prompt({ inputId: crypto.randomUUID(), text: `queued-${index}` })
    }

    const pendingPrompt = session.prompt({
      inputId: crypto.randomUUID(),
      text: 'must-not-be-acknowledged',
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await session.close()

    await expect(pendingPrompt).resolves.toMatchObject({ disposition: 'dropped' })
  })
})

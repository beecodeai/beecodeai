import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { GooseRuntimeSession } from '../../../src/runtime/goose/GooseRuntimeSession'
import { GOOSE_ACP_REQUEST_TIMEOUT_MS } from '../../../src/runtime/goose/process-cleanup'

function makeSession(
  overrides: {
    closeSession?: ReturnType<typeof vi.fn>
    cancel?: ReturnType<typeof vi.fn>
    kill?: ReturnType<typeof vi.fn>
    prompt?: ReturnType<typeof vi.fn>
  } = {},
) {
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
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return result
  })
  proc.off = vi.fn()
  const conn = {
    closeSession: overrides.closeSession ?? vi.fn().mockResolvedValue(undefined),
    cancel: overrides.cancel ?? vi.fn().mockResolvedValue(undefined),
    prompt: overrides.prompt ?? vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    signal: new AbortController().signal,
  }
  let updateHandler: ((update: Record<string, unknown>) => void) | undefined
  const session = new GooseRuntimeSession({
    sessionId: 585616,
    extSessionId: 'goose-session',
    conn: conn as never,
    proc: proc as never,
    onUpdate: (handler) => {
      updateHandler = handler
    },
  })
  return {
    session,
    conn,
    proc,
    emitUpdate(update: Record<string, unknown>) {
      updateHandler?.(update)
    },
  }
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
    const first = messages.next()

    await fixture.session.prompt({ text: 'run tool' })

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
    const first = messages.next()

    await fixture.session.prompt({ text: 'run tool' })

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

  it('acknowledges interrupt after Goose confirms cancellation', async () => {
    const { session, conn } = makeSession()
    ;(session as unknown as { _status: string })._status = 'turn-running'

    await session.interrupt()

    expect(conn.cancel).toHaveBeenCalledWith({ sessionId: 'goose-session' })
  })

  it('bounds an unresponsive ACP cancel rather than hanging interrupt', async () => {
    vi.useFakeTimers()
    try {
      const { session, proc } = makeSession({
        cancel: vi.fn(() => new Promise<void>(() => undefined)),
      })
      ;(session as unknown as { _status: string })._status = 'turn-running'
      const interrupting = session.interrupt()
      const interruptFailure = expect(interrupting).rejects.toThrow('session/cancel timed out')
      await vi.advanceTimersByTimeAsync(GOOSE_ACP_REQUEST_TIMEOUT_MS)
      await interruptFailure
      expect(proc.kill).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('turns an unexpected Goose process exit into a consumer failure after preserving termination output', async () => {
    const { session, proc } = makeSession()
    const messages = session.messages()[Symbol.asyncIterator]()
    const first = messages.next()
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
    await expect(session.prompt({ text: 'late input' })).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('drops a prompt that was waiting on a full inbox when close wins the race', async () => {
    const { session } = makeSession()
    for (let index = 0; index < 64; index++) {
      await session.prompt({ text: `queued-${index}` })
    }

    const pendingPrompt = session.prompt({ text: 'must-not-be-acknowledged' })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await session.close()

    await expect(pendingPrompt).resolves.toMatchObject({ disposition: 'dropped' })
  })
})

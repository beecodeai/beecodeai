import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { DeepSeekHarnessSessionUpdateHandler } from '../../../src/runtime/deepseekharness/client-connection'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import {
  DEEPSEEK_HARNESS_ACP_REQUEST_TIMEOUT_MS,
  DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS,
} from '../../../src/runtime/deepseekharness/process-cleanup'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import {
  RUNTIME_INTERRUPT_FAILED_MESSAGE,
  RuntimeInterruptFailedError,
} from '../../../src/runtime/worker/worker-protocol'
import { WorkerSession } from '../../../src/runtime/worker/worker-session'

function makeSession(
  overrides: {
    prompt?: ReturnType<typeof vi.fn>
    cancel?: ReturnType<typeof vi.fn>
    closeSession?: ReturnType<typeof vi.fn>
    emitExitOnKill?: boolean
    onKill?: () => void
  } = {},
) {
  let updateHandler: DeepSeekHarnessSessionUpdateHandler = () => undefined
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
    overrides.onKill?.()
    if (overrides.emitExitOnKill === false) return true
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return true
  })
  const conn = {
    prompt: overrides.prompt ?? vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    cancel: overrides.cancel ?? vi.fn().mockResolvedValue(undefined),
    closeSession: overrides.closeSession ?? vi.fn().mockResolvedValue(undefined),
    signal: new AbortController().signal,
  }
  let permissionFailure: Error | undefined
  const session = new DeepSeekHarnessRuntimeSession({
    sessionId: 43174,
    runtimeSessionId: 'native-session',
    conn: conn as never,
    proc: proc as never,
    onUpdate(handler) {
      updateHandler = handler
    },
    takePermissionFailure() {
      const result = permissionFailure
      permissionFailure = undefined
      return result
    },
  })
  return {
    session,
    conn,
    proc,
    emitUpdate(update: Record<string, unknown>) {
      updateHandler(update)
    },
    setPermissionFailure(error: Error) {
      permissionFailure = error
    },
  }
}

describe('DeepSeekHarnessRuntimeSession', () => {
  it('projects one complete turn and context usage', async () => {
    let emitUpdate: (update: Record<string, unknown>) => void = () => undefined
    const fixture = makeSession({
      prompt: vi.fn().mockImplementation(async () => {
        emitUpdate({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
        })
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
        })
        emitUpdate({ sessionUpdate: 'usage_update', used: 250, size: 1_000_000 })
        return { stopReason: 'end_turn' }
      }),
    })
    emitUpdate = fixture.emitUpdate
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })
    await vi.waitFor(() =>
      expect(
        outputs
          .flatMap((output) => output.normalized)
          .filter((message) => message.type === 'result'),
      ).toHaveLength(1),
    )
    await expect(fixture.session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 250, maxTokens: 1_000_000 },
    })
    await fixture.session.close()
    await consumer

    expect(JSON.stringify(outputs)).toContain('thinking')
    expect(JSON.stringify(outputs)).toContain('answer')
    expect(fixture.conn.closeSession).toHaveBeenCalledWith({ sessionId: 'native-session' })
  })

  it('turns an unexpected permission request into an error terminal', async () => {
    const fixture = makeSession({
      prompt: vi.fn().mockImplementation(async () => {
        fixture.setPermissionFailure(new Error('unexpected permission request'))
        return { stopReason: 'end_turn' }
      }),
    })
    const outputs: RuntimeOutput[] = []
    const consumerFailure = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })().catch((error) => error)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'write file' })
    await expect(consumerFailure).resolves.toMatchObject({
      message: 'unexpected permission request',
    })
    expect(JSON.stringify(outputs)).toContain('unexpected permission request')
    expect(outputs.flatMap((output) => output.normalized)).not.toContainEqual(
      expect.objectContaining({ terminal_reason: 'aborted_streaming' }),
    )
    await expect(
      fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'must be rejected' }),
    ).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('waits for prompt cancellation and permits a later turn', async () => {
    let resolveFirst!: (value: { stopReason: string }) => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({ stopReason: 'end_turn' })
    const cancel = vi.fn().mockImplementation(async () => {
      resolveFirst({ stopReason: 'cancelled' })
    })
    const fixture = makeSession({ prompt, cancel })
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await fixture.session.interrupt()
    await vi.waitFor(() => expect(JSON.stringify(outputs)).toContain('interrupted'))
    expect(
      outputs
        .flatMap((output) => output.normalized)
        .filter(
          (message) => message.type === 'result' && message.terminal_reason === 'aborted_streaming',
        ),
    ).toHaveLength(1)
    await expect(
      fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'continue' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    await fixture.session.close()
    await consumer
  })

  it('fails closed when cancel succeeds but the prompt settles without cancelled', async () => {
    let resolvePrompt!: (value: { stopReason: string }) => void
    const fixture = makeSession({
      prompt: vi.fn(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolvePrompt = resolve
          }),
      ),
      cancel: vi.fn(async () => resolvePrompt({ stopReason: 'end_turn' })),
    })
    const outputs: RuntimeOutput[] = []
    const consumerFailure = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })().catch((error) => error)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledOnce())
    await expect(fixture.session.interrupt()).rejects.toBeInstanceOf(RuntimeInterruptFailedError)
    await expect(consumerFailure).resolves.toBeInstanceOf(RuntimeInterruptFailedError)

    expect(fixture.proc.kill).toHaveBeenCalledOnce()
    expect(outputs.flatMap((output) => output.normalized)).toEqual([
      expect.objectContaining({ status: 'process_died' }),
    ])
  })

  it('fails closed when a permission request races with a confirmed cancellation', async () => {
    let resolvePrompt!: (value: { stopReason: string }) => void
    const fixture = makeSession({
      prompt: vi.fn(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolvePrompt = resolve
          }),
      ),
      cancel: vi.fn(async () => {
        fixture.setPermissionFailure(new Error('unexpected permission request'))
        resolvePrompt({ stopReason: 'cancelled' })
      }),
    })
    const outputs: RuntimeOutput[] = []
    const consumerFailure = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })().catch((error) => error)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledOnce())
    await expect(fixture.session.interrupt()).rejects.toBeInstanceOf(RuntimeInterruptFailedError)
    await expect(consumerFailure).resolves.toBeInstanceOf(Error)

    const normalized = outputs.flatMap((output) => output.normalized)
    expect(JSON.stringify(normalized)).toContain('unexpected permission request')
    expect(normalized).not.toContainEqual(
      expect.objectContaining({ terminal_reason: 'aborted_streaming' }),
    )
    expect(normalized).not.toContainEqual(
      expect.objectContaining({ subtype: 'success', result: 'Turn interrupted' }),
    )
    await expect(
      fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'must be rejected' }),
    ).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('fails closed when session/cancel rejects without fabricating interrupted output', async () => {
    let rejectPrompt!: (error: Error) => void
    const fixture = makeSession({
      cancel: vi.fn().mockRejectedValue(new Error('cancel rejected')),
      prompt: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectPrompt = reject
          }),
      ),
      onKill: () => rejectPrompt(new Error('ACP connection closed')),
    })
    const outputs: RuntimeOutput[] = []
    const consumerFailure = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })().catch((error) => error)

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledOnce())
    await expect(fixture.session.interrupt()).rejects.toMatchObject({
      name: 'RuntimeInterruptFailedError',
      message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
    })
    await expect(consumerFailure).resolves.toMatchObject({
      name: 'RuntimeInterruptFailedError',
      message: RUNTIME_INTERRUPT_FAILED_MESSAGE,
    })

    expect(fixture.proc.kill).toHaveBeenCalledOnce()
    expect(outputs.flatMap((output) => output.normalized)).toEqual([
      expect.objectContaining({ status: 'process_died' }),
    ])
  })

  it('fails closed when session/cancel times out and the prompt never settles', async () => {
    vi.useFakeTimers()
    try {
      const fixture = makeSession({
        cancel: vi.fn(() => new Promise<void>(() => undefined)),
        prompt: vi.fn(() => new Promise(() => undefined)),
      })
      const outputs: RuntimeOutput[] = []
      const consumerFailure = (async () => {
        for await (const output of fixture.session.messages()) outputs.push(output)
      })().catch((error) => error)

      await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
      await vi.advanceTimersByTimeAsync(0)
      const interruptFailure = fixture.session.interrupt().catch((error) => error)
      await vi.advanceTimersByTimeAsync(DEEPSEEK_HARNESS_ACP_REQUEST_TIMEOUT_MS)
      await expect(interruptFailure).resolves.toBeInstanceOf(RuntimeInterruptFailedError)
      await vi.advanceTimersByTimeAsync(DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS)
      await expect(consumerFailure).resolves.toBeInstanceOf(RuntimeInterruptFailedError)

      expect(fixture.proc.kill).toHaveBeenCalledOnce()
      expect(outputs.flatMap((output) => output.normalized)).toEqual([
        expect.objectContaining({ status: 'process_died' }),
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails closed when cancel succeeds but the prompt does not settle', async () => {
    vi.useFakeTimers()
    try {
      const fixture = makeSession({ prompt: vi.fn(() => new Promise(() => undefined)) })
      const outputs: RuntimeOutput[] = []
      const consumerFailure = (async () => {
        for await (const output of fixture.session.messages()) outputs.push(output)
      })().catch((error) => error)

      await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'long task' })
      await vi.advanceTimersByTimeAsync(0)
      const interruptFailure = fixture.session.interrupt().catch((error) => error)
      await vi.advanceTimersByTimeAsync(DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS)
      await expect(interruptFailure).resolves.toBeInstanceOf(RuntimeInterruptFailedError)
      await vi.advanceTimersByTimeAsync(DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS)
      await expect(consumerFailure).resolves.toBeInstanceOf(RuntimeInterruptFailedError)

      expect(fixture.proc.kill).toHaveBeenCalledOnce()
      expect(outputs.flatMap((output) => output.normalized)).toEqual([
        expect.objectContaining({ status: 'process_died' }),
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists only the dead terminal when interrupt fails', async () => {
    let rejectPrompt!: (error: Error) => void
    const fixture = makeSession({
      cancel: vi.fn().mockRejectedValue(new Error('cancel rejected')),
      prompt: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectPrompt = reject
          }),
      ),
      onKill: () => rejectPrompt(new Error('ACP connection closed')),
    })
    let committedThrough = 0
    const writer = {
      append: vi.fn(() => ({ committedThrough: ++committedThrough })),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: fixture.session,
      runtimeType: 'deepseekharness',
      writer,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer().catch(() => undefined)

    await worker.input({ text: 'long task' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledOnce())
    const failure = await worker.interrupt().catch((error) => error)
    expect(failure).toBeInstanceOf(RuntimeInterruptFailedError)
    await worker.fail(failure)

    const persisted = writer.append.mock.calls.flatMap(([raw, normalized]) => [raw, ...normalized])
    expect(JSON.stringify(persisted)).not.toContain('aborted_streaming')
    expect(JSON.stringify(persisted)).not.toContain('Turn interrupted')
    expect(
      persisted.filter(
        (entry) =>
          entry.contentType === 'control_fact' &&
          JSON.parse(entry.content).type === 'SessionTerminated',
      ),
    ).toEqual([
      expect.objectContaining({
        content: expect.stringContaining('RUNTIME_WORKER_INTERRUPT_FAILED'),
      }),
    ])
  })

  it('persists permission failure instead of interrupted when permission races with cancel', async () => {
    let resolvePrompt!: (value: { stopReason: string }) => void
    const fixture = makeSession({
      prompt: vi.fn(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolvePrompt = resolve
          }),
      ),
      cancel: vi.fn(async () => {
        fixture.setPermissionFailure(new Error('unexpected permission request'))
        resolvePrompt({ stopReason: 'cancelled' })
      }),
    })
    let committedThrough = 0
    const writer = {
      append: vi.fn(() => ({ committedThrough: ++committedThrough })),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: fixture.session,
      runtimeType: 'deepseekharness',
      writer,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer().catch(() => undefined)

    await worker.input({ text: 'long task' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledOnce())
    const failure = await worker.interrupt().catch((error) => error)
    expect(failure).toBeInstanceOf(RuntimeInterruptFailedError)
    await worker.fail(failure)

    const persisted = writer.append.mock.calls.flatMap(([raw, normalized]) => [raw, ...normalized])
    expect(JSON.stringify(persisted)).toContain('unexpected permission request')
    expect(JSON.stringify(persisted)).not.toContain('aborted_streaming')
    expect(JSON.stringify(persisted)).not.toContain('Turn interrupted')
    expect(
      persisted.filter(
        (entry) =>
          entry.contentType === 'control_fact' &&
          JSON.parse(entry.content).type === 'SessionTerminated',
      ),
    ).toEqual([
      expect.objectContaining({
        content: expect.stringContaining('RUNTIME_WORKER_INTERRUPT_FAILED'),
      }),
    ])
  })
})

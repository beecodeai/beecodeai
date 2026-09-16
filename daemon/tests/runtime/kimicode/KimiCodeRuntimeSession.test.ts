import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import type { KimiSessionUpdateHandler } from '../../../src/runtime/kimicode/client-connection'
import { KimiCodeRuntimeSession } from '../../../src/runtime/kimicode/KimiCodeRuntimeSession'

function makeSession(prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' })) {
  let updateHandler: KimiSessionUpdateHandler = () => undefined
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
  const conn = {
    prompt,
    cancel: vi.fn().mockResolvedValue(undefined),
    signal: new AbortController().signal,
  }
  const session = new KimiCodeRuntimeSession({
    sessionId: 43113,
    runtimeSessionId: 'kimi-session',
    extSessionId: 'kimi-session',
    conn: conn as never,
    proc: proc as never,
    onUpdate(handler) {
      updateHandler = handler
    },
    systemPrompt: 'SYSTEM RULE',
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

async function collectUntil(
  session: KimiCodeRuntimeSession,
  count: number,
): Promise<{ outputs: RuntimeOutput[]; consumer: Promise<void> }> {
  const outputs: RuntimeOutput[] = []
  const consumer = (async () => {
    for await (const output of session.messages()) outputs.push(output)
  })()
  await vi.waitFor(() => expect(outputs.length).toBeGreaterThanOrEqual(count))
  return { outputs, consumer }
}

describe('KimiCodeRuntimeSession', () => {
  it('serializes busy inputs as later turns and injects the system prompt once', async () => {
    let resolveFirst!: (value: { stopReason: string }) => void
    const first = new Promise<{ stopReason: string }>((resolve) => {
      resolveFirst = resolve
    })
    const prompt = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async () => ({ stopReason: 'end_turn' }))
    const fixture = makeSession(prompt)
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'second' })
    expect(prompt).toHaveBeenCalledTimes(1)
    fixture.emitUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'first answer' },
    })
    resolveFirst({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    fixture.emitUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'second answer' },
    })
    await vi.waitFor(() =>
      expect(
        outputs.flatMap((output) => output.normalized).filter((msg) => msg.type === 'result'),
      ).toHaveLength(2),
    )

    expect(prompt.mock.calls[0]?.[0]).toEqual({
      sessionId: 'kimi-session',
      prompt: [{ type: 'text', text: '<system>\nSYSTEM RULE\n</system>\n\nfirst' }],
    })
    expect(prompt.mock.calls[1]?.[0]).toEqual({
      sessionId: 'kimi-session',
      prompt: [{ type: 'text', text: 'second' }],
    })
    await fixture.session.close()
    await consumer
  })

  it('reports an empty end_turn as an explicit error', async () => {
    const fixture = makeSession()
    const pending = collectUntil(fixture.session, 1)
    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'empty' })
    const { outputs, consumer } = await pending

    expect(outputs.flatMap((output) => output.normalized)).toContainEqual(
      expect.objectContaining({
        type: 'result',
        subtype: 'error_during_execution',
        result: 'Kimi 未返回回答',
      }),
    )
    await fixture.session.close()
    await consumer
  })

  it('includes the trailing usage update in the same turn result', async () => {
    let resolvePrompt!: (value: { stopReason: string }) => void
    const fixture = makeSession(
      vi.fn(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolvePrompt = resolve
          }),
      ),
    )
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()
    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'usage' })
    await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf('function'))
    fixture.emitUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'answer' },
    })
    resolvePrompt({ stopReason: 'end_turn' })
    queueMicrotask(() => {
      fixture.emitUpdate({ sessionUpdate: 'usage_update', used: 321, size: 1_000 })
    })

    await vi.waitFor(() =>
      expect(outputs.flatMap((output) => output.normalized)).toContainEqual(
        expect.objectContaining({
          type: 'result',
          usage: { used: 321, size: 1_000 },
        }),
      ),
    )
    const usageIndex = outputs.findIndex(
      (output) => (output.raw as Record<string, unknown>).sessionUpdate === 'usage_update',
    )
    const resultIndex = outputs.findIndex((output) =>
      output.normalized.some((message) => message.type === 'result'),
    )
    expect(usageIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(usageIndex)
    await expect(fixture.session.getContextUsage()).resolves.toEqual({
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: 321,
        maxTokens: 1_000,
        rawMaxTokens: 1_000,
        percentage: 32.1,
        source: 'kimicode.acp.usage_update',
      },
    })
    await fixture.session.close()
    await consumer
  })

  it('does not attach a previous turn usage update to a later result', async () => {
    let resolveFirst!: (value: { stopReason: string }) => void
    let resolveSecond!: (value: { stopReason: string }) => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolveSecond = resolve
          }),
      )
    const fixture = makeSession(prompt)
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledTimes(1))
    fixture.emitUpdate({ sessionUpdate: 'usage_update', used: 123, size: 1_000 })
    fixture.emitUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'first answer' },
    })
    resolveFirst({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(
        outputs
          .flatMap((output) => output.normalized)
          .filter((message) => message.type === 'result'),
      ).toHaveLength(1),
    )

    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'second' })
    await vi.waitFor(() => expect(fixture.conn.prompt).toHaveBeenCalledTimes(2))
    fixture.emitUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'second answer' },
    })
    resolveSecond({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(
        outputs
          .flatMap((output) => output.normalized)
          .filter((message) => message.type === 'result'),
      ).toHaveLength(2),
    )

    const results = outputs
      .flatMap((output) => output.normalized)
      .filter((message) => message.type === 'result')
    expect(results[0]).toEqual(expect.objectContaining({ usage: { used: 123, size: 1_000 } }))
    expect(results[1]).toHaveProperty('usage', undefined)
    await fixture.session.close()
    await consumer
  })

  it('waits for the active prompt to settle after cancel and emits one interrupted terminal', async () => {
    let resolvePrompt!: (value: { stopReason: string }) => void
    const prompt = vi.fn(
      () =>
        new Promise<{ stopReason: string }>((resolve) => {
          resolvePrompt = resolve
        }),
    )
    const fixture = makeSession(prompt)
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()
    await fixture.session.prompt({ inputId: crypto.randomUUID(), text: 'sleep' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce())

    let interruptSettled = false
    const interrupt = fixture.session.interrupt().then(() => {
      interruptSettled = true
    })
    await vi.waitFor(() => expect(fixture.conn.cancel).toHaveBeenCalledOnce())
    expect(interruptSettled).toBe(false)
    resolvePrompt({ stopReason: 'cancelled' })
    await interrupt
    await vi.waitFor(() =>
      expect(
        outputs
          .flatMap((output) => output.normalized)
          .filter((msg) => msg.type === 'result' && 'terminal_reason' in msg),
      ).toHaveLength(1),
    )

    await fixture.session.close()
    await consumer
  })

  it('terminates the process directly because Kimi ACP has no session/close contract', async () => {
    const fixture = makeSession()
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()
    await fixture.session.close()
    await consumer
    expect(fixture.proc.stdin.destroy).toHaveBeenCalledOnce()
    expect(fixture.proc.kill).toHaveBeenCalledWith('SIGTERM')
    expect(outputs.flatMap((output) => output.normalized)).not.toContainEqual(
      expect.objectContaining({ type: 'system', subtype: 'status', status: 'process_died' }),
    )
  })
})

import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { AntigravityRuntimeSession } from '../../../src/runtime/antigravity/AntigravityRuntimeSession'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { INPUT_CONSUMED, TURN_STARTED } from '../../../src/session/control-facts'

type PendingPrompt = {
  text: string
  resolve(value: Record<string, unknown>): void
  reject(error: unknown): void
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    await tick()
    if (predicate()) return
  }
  throw new Error('condition was not reached')
}

function createHarness() {
  const controller = new AbortController()
  const pending: PendingPrompt[] = []
  const onPrompt = vi.fn((params: Record<string, unknown>) => {
    const prompt = params.prompt as Array<{ text: string }>
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.push({ text: prompt[0]!.text, resolve, reject })
    })
  })
  const conn = {
    signal: controller.signal,
    prompt: onPrompt,
    cancel: vi.fn(async () => {}),
    closeSession: vi.fn(async () => ({})),
  }
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal: NodeJS.Signals) {
      proc.signalCode = signal
      proc.exitCode = 0
      queueMicrotask(() => proc.emit('exit', 0, signal))
      return true
    },
  })
  let updateHandler: ((update: Record<string, unknown>) => void) | null = null
  const session = new AntigravityRuntimeSession({
    sessionId: 1,
    runtimeSessionId: 'native-1',
    conn: conn as never,
    proc: proc as never,
    onUpdate: (handler) => {
      updateHandler = handler
    },
    initialModel: 'gemini-4-neon',
  })
  const outputs: RuntimeOutput[] = []
  const consumer = (async () => {
    for await (const output of session.messages()) outputs.push(output)
  })()
  void consumer.catch(() => undefined)
  const controlFacts = () =>
    outputs
      .filter((output) => output.rawContentType === 'control_fact')
      .map((output) => output.raw as Record<string, unknown>)
  const finalMessages = () =>
    outputs
      .filter((output) =>
        output.normalized.some((message) => {
          const type = (message as { type?: string }).type
          return type === 'result'
        }),
      )
      .map((output) => output.normalized[0] as Record<string, unknown>)
  const sendUpdate = (update: Record<string, unknown>) => {
    if (!updateHandler) throw new Error('session update handler not registered')
    updateHandler(update)
  }
  return {
    session,
    conn,
    proc,
    pending,
    outputs,
    consumer,
    controlFacts,
    finalMessages,
    sendUpdate,
  }
}

describe('AntigravityRuntimeSession', () => {
  it('runs a first turn: TurnStarted + InputConsumed + aggregated text + result usage', async () => {
    const h = createHarness()
    expect(await h.session.prompt({ inputId: 'evt:1', text: 'hello' })).toEqual({
      disposition: 'accepted',
    })
    await waitFor(() => h.pending.length === 1)
    expect(h.pending[0]!.text).toBe('hello')
    expect(h.controlFacts()).toEqual([
      { type: TURN_STARTED },
      { type: INPUT_CONSUMED, inputId: 'evt:1' },
    ])
    h.sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'Hel' },
    })
    h.sendUpdate({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'lo' },
    })
    h.sendUpdate({ sessionUpdate: 'usage_update', used: 12, size: 1_000_000 })
    h.pending[0]!.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    await waitFor(() => h.finalMessages().length === 1)
    expect(h.finalMessages()[0]).toMatchObject({
      type: 'result',
      subtype: 'success',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    const aggregated = h.outputs.filter((output) => output.rawContentType === 'aggregated_text')
    expect(aggregated).toHaveLength(1)
    expect((aggregated[0]!.normalized[0] as any).message.content).toEqual([
      { type: 'text', text: 'Hello' },
    ])
    expect(h.outputs.filter((output) => output.rawContentType === 'delta_chunk')).toHaveLength(2)
    expect(await h.session.getContextUsage()).toMatchObject({
      status: 'available',
      usage: { totalTokens: 12, maxTokens: 1_000_000, model: 'gemini-4-neon' },
    })
  })

  it('steers into the active turn; old prompt ack is not terminal and usage is summed', async () => {
    const h = createHarness()
    await h.session.prompt({ inputId: 'evt:1', text: 'first' })
    await waitFor(() => h.pending.length === 1)
    await h.session.prompt({ inputId: 'evt:2', text: 'steer' })
    await waitFor(() => h.pending.length === 2)
    expect(h.pending[1]!.text).toBe('steer')
    expect(h.controlFacts()).toEqual([
      { type: TURN_STARTED },
      { type: INPUT_CONSUMED, inputId: 'evt:1' },
    ])

    h.pending[0]!.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
    })
    await waitFor(() => h.controlFacts().length === 3)
    expect(h.controlFacts()[2]).toEqual({ type: INPUT_CONSUMED, inputId: 'evt:2' })
    expect(h.finalMessages()).toHaveLength(0)

    h.pending[1]!.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    })
    await waitFor(() => h.finalMessages().length === 1)
    expect(h.finalMessages()[0]).toMatchObject({
      type: 'result',
      subtype: 'success',
      usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
    })
    expect(h.controlFacts().filter((fact) => fact.type === TURN_STARTED)).toHaveLength(1)
  })

  it('defers a steer rejected while waiting for permission and resends it as the next turn', async () => {
    const h = createHarness()
    await h.session.prompt({ inputId: 'evt:1', text: 'first' })
    await waitFor(() => h.pending.length === 1)
    await h.session.prompt({ inputId: 'evt:2', text: 'later' })
    await waitFor(() => h.pending.length === 2)
    h.pending[1]!.reject(
      Object.assign(
        new Error(
          "Can't add this prompt to session native-1: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
        ),
        { code: -32603 },
      ),
    )
    await tick()
    // 被拒的输入没有 InputConsumed，当前 turn 继续等第一个 prompt 的终态。
    expect(h.controlFacts()).toEqual([
      { type: TURN_STARTED },
      { type: INPUT_CONSUMED, inputId: 'evt:1' },
    ])
    expect(h.finalMessages()).toHaveLength(0)

    h.pending[0]!.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
    })
    await waitFor(() => h.finalMessages().length === 1)
    await waitFor(() => h.pending.length === 3)
    expect(h.pending[2]!.text).toBe('later')
    expect(h.controlFacts()).toEqual([
      { type: TURN_STARTED },
      { type: INPUT_CONSUMED, inputId: 'evt:1' },
      { type: TURN_STARTED },
      { type: INPUT_CONSUMED, inputId: 'evt:2' },
    ])
    expect(h.finalMessages()).toHaveLength(1)

    h.pending[2]!.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    })
    await waitFor(() => h.finalMessages().length === 2)
    expect(h.finalMessages()[1]).toMatchObject({
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    })
  })

  it('sends cancel and settles interrupt when the prompt returns cancelled', async () => {
    const h = createHarness()
    await h.session.prompt({ inputId: 'evt:1', text: 'long' })
    await waitFor(() => h.pending.length === 1)
    const interrupt = h.session.interrupt()
    await waitFor(() => h.conn.cancel.mock.calls.length === 1)
    h.pending[0]!.resolve({ stopReason: 'cancelled' })
    expect(await interrupt).toEqual({ settled: true })
    await waitFor(() => h.finalMessages().length === 1)
    expect(h.finalMessages()[0]).toMatchObject({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_streaming',
    })
  })

  it('closes cleanly: closeSession + process termination + dropped prompts afterwards', async () => {
    const h = createHarness()
    await h.session.prompt({ inputId: 'evt:1', text: 'work' })
    await waitFor(() => h.pending.length === 1)
    await h.session.close()
    expect(h.conn.closeSession).toHaveBeenCalledWith({ sessionId: 'native-1' })
    expect(h.proc.signalCode).toBe('SIGTERM')
    await h.consumer
    expect(await h.session.prompt({ inputId: 'evt:2', text: 'x' })).toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  it('reports unavailable context usage before any usage_update', async () => {
    const h = createHarness()
    expect(await h.session.getContextUsage()).toMatchObject({
      status: 'unavailable',
      reason: 'no_data',
    })
  })
})

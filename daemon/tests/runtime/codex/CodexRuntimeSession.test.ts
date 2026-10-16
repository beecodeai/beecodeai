/**
 * CodexRuntimeSession 事件处理测试
 *
 * 覆盖场景：
 * 1. pre-start buffer: start resolve 前收到 item/completed → 不丢
 * 2. steer 成功: running 态 prompt() → steer → accepted
 * 3. stale expectedTurnId → steer false → fallback 新 turn
 * 4. steer RPC 错误(非 stale) → failed + dead
 * 5. interrupt → status=interrupted → markTurnEnded
 * 6. close → unsubscribe + client.close
 * 7. turn failed → keep session alive for the next turn
 * 8. pre-start buffer preserves continuation turn notifications
 * 9. fast turn completed in pre-start → session becomes idle
 */

import { describe, expect, it, vi } from 'vitest'
import { CodexRuntimeSession } from '../../../src/runtime/codex/CodexRuntimeSession'
import { nextBusinessOutput, withoutLifecycleSignals } from '../../helpers/runtime-signals'

interface StoredListener {
  method: string
  listener: (ev: { method: string; params: Record<string, unknown> }) => void
}

function makeMockClient({ autoTurnStarted = true }: { autoTurnStarted?: boolean } = {}) {
  const listeners = [] as StoredListener[] & {
    notificationListeners?: Array<
      (notification: { method: string; params: Record<string, unknown> }) => void
    >
  }
  const notificationListeners: Array<
    (notification: { method: string; params: Record<string, unknown> }) => void
  > = []
  listeners.notificationListeners = notificationListeners
  const turnStart = vi.fn()
  const turnSteer = vi.fn()
  const turnInterrupt = vi.fn()
  const clientClose = vi.fn()
  let unsubCallCount = 0

  const start = async (params: { threadId?: string }) => {
    const response = await turnStart(params)
    const turn = (response as { turn?: { id?: string; status?: string } }).turn
    if (autoTurnStarted && typeof params.threadId === 'string' && typeof turn?.id === 'string') {
      fireNotification(notificationListeners, 'turn/started', {
        threadId: params.threadId,
        turn: { id: turn.id, status: turn.status ?? 'inProgress' },
      })
    }
    return response
  }

  return {
    listeners,
    notificationListeners,
    turnStart,
    turnSteer,
    turnInterrupt,
    clientClose,
    getUnsubCallCount: () => unsubCallCount,
    mock: {
      onEvent: vi.fn((_method: string, listener: StoredListener['listener']) => {
        const entry = { method: _method, listener }
        listeners.push(entry)
        // Proper unsubscribe that removes from listeners array
        const unsub = () => {
          unsubCallCount++
          const idx = listeners.indexOf(entry)
          if (idx !== -1) listeners.splice(idx, 1)
        }
        return unsub
      }),
      onNotification: vi.fn(
        (listener: (notification: { method: string; params: Record<string, unknown> }) => void) => {
          notificationListeners.push(listener)
        },
      ),
      turn: {
        start,
        steer: turnSteer,
        interrupt: turnInterrupt,
      },
      close: clientClose,
    },
  }
}

function fireNotification(
  listeners: Array<(notification: { method: string; params: Record<string, unknown> }) => void>,
  method: string,
  params: Record<string, unknown>,
): void {
  for (const listener of listeners) listener({ method, params })
}

function fireEvent(
  listeners: StoredListener[],
  method: string,
  params: Record<string, unknown>,
): void {
  // Copy because listeners may be mutated during iteration (by unsubscribe)
  for (const l of [...listeners]) {
    if (l.method === method) {
      l.listener({ method, params } as never)
    }
  }
  fireNotification(listeners.notificationListeners ?? [], method, params)
}

/**
 * Concurrent message collection: starts a collector, fires an event that
 * pushes a result, closes the session to end the messages loop.
 */
async function collectThenClose(
  session: CodexRuntimeSession,
  fire: () => void,
): Promise<unknown[]> {
  const collected: unknown[] = []
  const done = new Promise<unknown[]>((resolve) => {
    void (async () => {
      for await (const msg of session.messages()) {
        collected.push(msg)
      }
      resolve(collected)
    })()
  })

  fire()
  // Let the event propagate
  await new Promise((r) => setTimeout(r, 10))
  await session.close()

  return done
}

/** 取本会话产出的续跑信号文本（raw control fact `ContinuationRequested`）。 */
function continuationTexts(outputs: unknown[]): string[] {
  return outputs
    .filter((output) => {
      const o = output as { rawContentType?: string; raw?: { type?: string } }
      return o.rawContentType === 'control_fact' && o.raw?.type === 'ContinuationRequested'
    })
    .map((output) => (output as { raw: { text: string } }).raw.text)
}

describe('CodexRuntimeSession (TurnOrientedSession)', () => {
  it('persists buffered and live app-server stderr as raw error output', async () => {
    const { mock } = makeMockClient()
    let stderrHandler: ((line: string) => void) | undefined
    const session = new CodexRuntimeSession({
      sessionId: 259061,
      client: mock as never,
      threadId: 'thread-1',
      pendingStderr: ['startup diagnostic'],
      installStderrHandler: (handler) => {
        stderrHandler = handler
      },
    })
    const messages = session.messages()

    expect((await messages.next()).value).toEqual(
      expect.objectContaining({
        raw: { source: 'codex-stderr', message: 'startup diagnostic' },
        rawContentType: 'stderr',
      }),
    )

    const liveOutput = messages.next()
    stderrHandler?.('live diagnostic')
    expect((await liveOutput).value).toEqual(
      expect.objectContaining({
        raw: { source: 'codex-stderr', message: 'live diagnostic' },
        rawContentType: 'stderr',
      }),
    )

    await session.close()
  }, 500)

  it('passes configured reasoning effort to turn.start', async () => {
    const { turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 570585,
      client: mock as never,
      threadId: 'thread-1',
      effort: 'medium',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })

    expect(turnStart).toHaveBeenCalledWith(expect.objectContaining({ effort: 'medium' }))
    await session.close()
  })

  it('omits effort from turn.start when a session has no override', async () => {
    const { turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 864972,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })

    expect(turnStart.mock.calls[0][0]).not.toHaveProperty('effort')
    await session.close()
  })

  it('persists non-UI notification as raw output', async () => {
    const { notificationListeners, turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })

    const session = new CodexRuntimeSession({
      sessionId: 841941,
      client: mock as never,
      threadId: 'thread-1',
    })

    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })
    fireNotification(notificationListeners, 'item/reasoning/textDelta', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'reasoning-1',
      delta: 'thinking',
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.close()
    await outputStream

    expect(outputs).toContainEqual({
      raw: {
        method: 'item/reasoning/textDelta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'reasoning-1',
          delta: 'thinking',
        },
      },
      normalized: [],
      rawContentType: 'delta_chunk',
    })
  })

  it('persists a late completed notification as raw output', async () => {
    const { notificationListeners, mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 849114,
      client: mock as never,
      threadId: 'thread-1',
    })
    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    fireNotification(notificationListeners, 'item/completed', {
      threadId: 'thread-1',
      turnId: 'finished-turn',
      item: { type: 'enteredReviewMode', id: 'review-late' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.close()
    await outputStream

    expect(outputs).toContainEqual({
      raw: {
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'finished-turn',
          item: { type: 'enteredReviewMode', id: 'review-late' },
        },
      },
      normalized: [],
      rawContentType: 'thread_item',
    })
  })

  it('projects a continuation turn command even when it was not launched locally', async () => {
    const { notificationListeners, mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 601716,
      client: mock as never,
      threadId: 'thread-1',
    })
    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    fireNotification(notificationListeners, 'item/completed', {
      threadId: 'thread-1',
      turnId: 'continuation-turn',
      item: {
        type: 'commandExecution',
        id: 'command-1',
        command: 'printf continuation',
        aggregatedOutput: 'continuation output',
        exitCode: 0,
        status: 'completed',
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.close()
    await outputStream

    expect(outputs).toContainEqual({
      raw: expect.objectContaining({ method: 'item/completed' }),
      normalized: [
        expect.objectContaining({
          type: 'assistant',
          message: expect.objectContaining({
            content: [
              expect.objectContaining({
                type: 'tool_use',
                name: 'Bash',
                input: { command: 'printf continuation' },
              }),
            ],
          }),
        }),
        expect.objectContaining({
          type: 'user',
          message: expect.objectContaining({
            content: [
              expect.objectContaining({
                type: 'tool_result',
                content: 'continuation output',
              }),
            ],
          }),
        }),
      ],
      rawContentType: 'thread_item',
    })
  })

  it('projects a continuation turn completion without changing local turn control state', async () => {
    const { notificationListeners, turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'controlled-turn', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 379956,
      client: mock as never,
      threadId: 'thread-1',
    })
    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })
    fireNotification(notificationListeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'continuation-turn', status: 'completed', error: null },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(outputs).toContainEqual({
      raw: expect.objectContaining({ method: 'turn/completed' }),
      normalized: [expect.objectContaining({ type: 'result', subtype: 'success' })],
      rawContentType: 'thread_item',
    })
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'steer current turn' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(mock.turn.steer).toHaveBeenCalledWith(
      expect.objectContaining({ expectedTurnId: 'controlled-turn' }),
    )

    await session.close()
    await outputStream
  })

  it('persists completed items even when they have no UI mapping', async () => {
    const { listeners, turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 270986,
      client: mock as never,
      threadId: 'thread-1',
    })
    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })
    fireEvent(listeners, 'item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'enteredReviewMode', id: 'review-1' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.close()
    await outputStream

    expect(outputs).toContainEqual({
      raw: {
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { type: 'enteredReviewMode', id: 'review-1' },
        },
      },
      normalized: [],
      rawContentType: 'thread_item',
    })
  })

  it('projects contextCompaction completion as one context_compaction marker', async () => {
    const { listeners, turnStart, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 270987,
      client: mock as never,
      threadId: 'thread-1',
    })
    const outputs: unknown[] = []
    const outputStream = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task' })
    fireEvent(listeners, 'item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'contextCompaction', id: 'compaction-1' },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.close()
    await outputStream

    expect(outputs).toContainEqual({
      raw: expect.objectContaining({ method: 'item/completed' }),
      normalized: [expect.objectContaining({ type: 'system', subtype: 'context_compaction' })],
      rawContentType: 'thread_item',
    })
  })

  // ── 场景 1: pre-start buffer ──────────────────────────────────
  it('pre-start buffer: event before turn.start resolves', async () => {
    const { listeners, turnStart, mock } = makeMockClient()

    let resolveStart: (v: unknown) => void = () => {}
    turnStart.mockReturnValue(
      new Promise((r) => {
        resolveStart = r
      }),
    )

    const session = new CodexRuntimeSession({
      sessionId: 726162,
      client: mock as never,
      threadId: 'thread-1',
    })

    const promptPromise = session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })

    fireEvent(listeners, 'item/completed', {
      item: { type: 'userMessage', id: 'msg-pre', content: [] },
      threadId: 'thread-1',
      turnId: 'turn-pre',
    })

    // Start collecting messages concurrently before resolving start
    const collected: unknown[] = []
    const collectDone = new Promise<unknown[]>((resolve) => {
      void (async () => {
        for await (const msg of session.messages()) {
          collected.push(msg)
        }
        resolve(collected)
      })()
    })

    // Resolve start (which replays buffered events including item/completed)
    resolveStart({ turn: { id: 'turn-pre', status: 'inProgress', items: [] } })
    await promptPromise

    // Close after giving time for replay
    await new Promise((r) => setTimeout(r, 10))
    await session.close()

    const msgs = await collectDone
    expect(msgs.length).toBeGreaterThanOrEqual(1) // userMessage item
  })

  it('uses the buffered turn/started ID when the start response disagrees', async () => {
    const { notificationListeners, turnStart, turnSteer, mock } = makeMockClient({
      autoTurnStarted: false,
    })

    let resolveStart: (value: unknown) => void = () => {}
    turnStart.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStart = resolve
      }),
    )
    turnSteer.mockResolvedValueOnce({ turnId: 'turn-notification' })

    const session = new CodexRuntimeSession({
      sessionId: 391114,
      client: mock as never,
      threadId: 'thread-1',
    })

    const firstPrompt = session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    fireNotification(notificationListeners, 'turn/started', {
      threadId: 'thread-1',
      turn: { id: 'turn-notification', status: 'inProgress' },
    })
    resolveStart({ turn: { id: 'turn-response', status: 'inProgress', items: [] } })
    await firstPrompt

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'follow-up' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(turnSteer).toHaveBeenCalledWith(
      expect.objectContaining({ expectedTurnId: 'turn-notification' }),
    )
    expect(turnStart).toHaveBeenCalledTimes(1)
  })

  it('waits for turn/started before allowing the next prompt to steer the new turn', async () => {
    const { notificationListeners, turnStart, turnSteer, mock } = makeMockClient({
      autoTurnStarted: false,
    })
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnSteer.mockResolvedValueOnce({ turnId: 'turn-1' })

    const session = new CodexRuntimeSession({
      sessionId: 13073,
      client: mock as never,
      threadId: 'thread-1',
    })

    let firstPromptSettled = false
    const firstPrompt = session
      .prompt({ inputId: crypto.randomUUID(), text: 'first' })
      .then((result) => {
        firstPromptSettled = true
        return result
      })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(firstPromptSettled).toBe(false)

    fireNotification(notificationListeners, 'turn/started', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'inProgress' },
    })

    await expect(firstPrompt).resolves.toEqual({ disposition: 'accepted' })
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'follow-up' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(turnStart).toHaveBeenCalledTimes(1)
    expect(turnSteer).toHaveBeenCalledWith(expect.objectContaining({ expectedTurnId: 'turn-1' }))
  })

  it('fails with a raw lifecycle diagnostic when turn/started does not arrive within one second', async () => {
    vi.useFakeTimers()
    try {
      const { turnStart, mock } = makeMockClient({ autoTurnStarted: false })
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 745350,
        client: mock as never,
        threadId: 'thread-1',
      })

      const output = session.messages().next()
      const prompt = session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
      let promptResult: Awaited<typeof prompt> | undefined
      void prompt.then((result) => {
        promptResult = result
      })

      await vi.advanceTimersByTimeAsync(1000)

      expect(promptResult).toEqual({
        disposition: 'failed',
        reason: 'Codex turn/start confirmation timed out after 1000ms for response turn turn-1',
      })
      await expect(output).resolves.toMatchObject({
        value: {
          raw: {
            source: 'codex-lifecycle',
            event: 'turn_started_timeout',
            threadId: 'thread-1',
            responseTurnId: 'turn-1',
            waitedMs: 1000,
          },
          normalized: [],
          rawContentType: 'error',
        },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a pending turn/started wait when the session closes', async () => {
    const { turnStart, mock } = makeMockClient({ autoTurnStarted: false })
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    const session = new CodexRuntimeSession({
      sessionId: 587932,
      client: mock as never,
      threadId: 'thread-1',
    })

    const prompt = session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    let promptResult: Awaited<typeof prompt> | undefined
    void prompt.then((result) => {
      promptResult = result
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    await session.close()

    expect(promptResult).toEqual({
      disposition: 'failed',
      reason: 'Codex session closed before turn/started',
    })
  })

  it('does not arm a turn/started wait when close wins before turn/start responds', async () => {
    vi.useFakeTimers()
    try {
      const { turnStart, mock } = makeMockClient({ autoTurnStarted: false })
      let resolveStart: (value: unknown) => void = () => {}
      turnStart.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStart = resolve
        }),
      )
      const session = new CodexRuntimeSession({
        sessionId: 276043,
        client: mock as never,
        threadId: 'thread-1',
      })

      const prompt = session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
      let promptResult: Awaited<typeof prompt> | undefined
      void prompt.then((result) => {
        promptResult = result
      })

      await session.close()
      resolveStart({ turn: { id: 'turn-1', status: 'inProgress', items: [] } })
      await vi.advanceTimersByTimeAsync(0)

      expect(promptResult).toEqual({ disposition: 'failed', reason: 'session is dead' })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  // ── 场景 2: steer 成功 ────────────────────────────────────────
  it('steer success: running prompt() → steer → accepted', async () => {
    const { listeners, turnStart, turnSteer, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnSteer.mockResolvedValueOnce({ turnId: 'turn-1' })

    const session = new CodexRuntimeSession({
      sessionId: 504050,
      client: mock as never,
      threadId: 'thread-1',
    })

    const r1 = await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })
    expect(r1).toEqual({ disposition: 'accepted' })

    const r2 = await session.prompt({ inputId: crypto.randomUUID(), text: 'inject mid-turn' })
    expect(r2).toEqual({ disposition: 'accepted' })
    expect(turnSteer).toHaveBeenCalledWith(expect.objectContaining({ expectedTurnId: 'turn-1' }))

    // Complete turn and collect
    const msgs = await collectThenClose(session, () => {
      fireEvent(listeners, 'turn/completed', {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed', error: null },
      })
    })
    expect(msgs.length).toBeGreaterThan(0)
  })

  it('resyncs to the active turn ID and retries one steer on an ID mismatch', async () => {
    const { turnStart, turnSteer, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-stale', status: 'inProgress' as const, items: [] },
    })
    turnSteer
      .mockRejectedValueOnce(
        new Error('expected active turn id `turn-stale` but found `turn-active`'),
      )
      .mockResolvedValueOnce({ turnId: 'turn-active' })

    const session = new CodexRuntimeSession({
      sessionId: 734491,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'first' })

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'follow-up' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(turnSteer).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expectedTurnId: 'turn-stale' }),
    )
    expect(turnSteer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ expectedTurnId: 'turn-active' }),
    )
    expect(turnStart).toHaveBeenCalledTimes(1)
  })

  it('retries the in-flight steer with a turn ID learned from turn/started', async () => {
    const { notificationListeners, turnStart, turnSteer, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-stale', status: 'inProgress' as const, items: [] },
    })
    let rejectFirstSteer: (error: Error) => void = () => {}
    turnSteer
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectFirstSteer = reject
        }),
      )
      .mockResolvedValueOnce({ turnId: 'turn-active' })

    const session = new CodexRuntimeSession({
      sessionId: 50272,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'first' })
    const followUp = session.prompt({ inputId: crypto.randomUUID(), text: 'follow-up' })
    fireNotification(notificationListeners, 'turn/started', {
      threadId: 'thread-1',
      turn: { id: 'turn-active', status: 'inProgress' },
    })
    rejectFirstSteer(new Error('expected active turn id `turn-stale` but found `turn-active`'))

    await expect(followUp).resolves.toEqual({ disposition: 'accepted' })
    expect(turnSteer).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expectedTurnId: 'turn-stale' }),
    )
    expect(turnSteer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ expectedTurnId: 'turn-active' }),
    )
    expect(turnStart).toHaveBeenCalledTimes(1)
  })

  // ── 场景 3: stale expectedTurnId → fallback ───────────────────
  it('stale expectedTurnId: steer returns false → fallback launchTurn', async () => {
    const { turnStart, turnSteer, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })

    const session = new CodexRuntimeSession({
      sessionId: 876580,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })
    expect(turnStart).toHaveBeenCalledTimes(1)

    // Session is still turn-running — steer will be called and fail
    turnSteer.mockRejectedValueOnce(new Error('no active turn to steer'))
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })

    const r2 = await session.prompt({ inputId: crypto.randomUUID(), text: 'task 2' })

    // steer WAS called with stale expectedTurnId
    expect(turnSteer).toHaveBeenCalledTimes(1)
    expect(turnSteer).toHaveBeenCalledWith(expect.objectContaining({ expectedTurnId: 'turn-1' }))

    // steer returned false → base fallback launchTurn
    expect(r2).toEqual({ disposition: 'accepted' })
    expect(turnStart).toHaveBeenCalledTimes(2)
    expect(turnStart.mock.calls[1][0]).toMatchObject({ threadId: 'thread-1' })

    session.close().catch(() => {})
  })

  // ── 场景 4: steer RPC 错误(非 stale) → failed ────────────────
  it('steer non-stale error: marks the session dead', async () => {
    const { turnStart, turnSteer, clientClose, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnSteer.mockRejectedValueOnce(new Error('RPC timeout'))

    const session = new CodexRuntimeSession({
      sessionId: 314314,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })

    const r2 = await session.prompt({ inputId: crypto.randomUUID(), text: 'inject' })
    expect(r2).toEqual({ disposition: 'failed', reason: 'RPC timeout' })

    await vi.waitFor(() => {
      expect(clientClose).toHaveBeenCalledTimes(1)
    })
    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'another task' }),
    ).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })

  // ── 场景 5: interrupt ────────────────────────────────────────
  it('interrupt: reaps terminal descendant process groups before acknowledging', async () => {
    const { turnStart, turnInterrupt, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnInterrupt.mockResolvedValueOnce(undefined)
    let release!: () => void
    const interruptDescendants = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const session = new CodexRuntimeSession({
      sessionId: 213347,
      client: mock as never,
      threadId: 'thread-1',
      interruptDescendants,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'run sleep 120' })

    let acknowledged = false
    const interrupt = session.interrupt().then(() => {
      acknowledged = true
    })
    await vi.waitFor(() => expect(interruptDescendants).toHaveBeenCalledOnce())
    expect(acknowledged).toBe(false)
    release()
    await interrupt
    expect(acknowledged).toBe(true)
  })

  it('interrupt: after interrupted, status returns to idle and accepts new turn', async () => {
    const { listeners, turnStart, turnInterrupt, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnInterrupt.mockResolvedValueOnce(undefined)

    const session = new CodexRuntimeSession({
      sessionId: 213346,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })

    await session.interrupt()
    expect(turnInterrupt).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'turn-1' }))

    // Fire interrupted → handleTurnCompleted → markTurnEnded → status idle
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'interrupted', error: null },
    })

    // Wait for synchronous handler to complete
    await new Promise((r) => setTimeout(r, 10))

    // Status should be idle → second prompt starts new turn
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })
    const r2 = await session.prompt({ inputId: crypto.randomUUID(), text: 'task 2' })
    expect(r2).toEqual({ disposition: 'accepted' })
    expect(turnStart).toHaveBeenCalledTimes(2)

    session.close().catch(() => {})
  })

  // ── 场景 6: close ─────────────────────────────────────────────
  it('close: call client.close without per-turn event subscriptions', async () => {
    const { turnStart, clientClose, getUnsubCallCount, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })

    const session = new CodexRuntimeSession({
      sessionId: 167302,
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })

    await session.close()
    expect(clientClose).toHaveBeenCalled()
    expect(getUnsubCallCount()).toBe(0)

    // turn/started is retained as a raw lifecycle notification before close.
    const msgs: unknown[] = []
    for await (const msg of session.messages()) {
      msgs.push(msg)
    }
    expect(withoutLifecycleSignals(msgs)).toEqual([
      expect.objectContaining({ raw: expect.objectContaining({ method: 'turn/started' }) }),
    ])
  })

  it('close: drains app-server terminal notifications emitted before client.close settles', async () => {
    const { notificationListeners, turnStart, clientClose, mock } = makeMockClient()
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    clientClose.mockImplementationOnce(async () => {
      fireNotification(notificationListeners, 'turn/completed', {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'interrupted', error: null },
      })
    })
    const session = new CodexRuntimeSession({
      sessionId: 340655,
      client: mock as never,
      threadId: 'thread-1',
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })

    await session.close()

    const messages = []
    for await (const message of session.messages()) messages.push(message)
    expect(messages).toContainEqual(
      expect.objectContaining({
        raw: expect.objectContaining({ method: 'turn/completed' }),
        normalized: [
          expect.objectContaining({
            type: 'result',
            subtype: 'success',
            terminal_reason: 'aborted_streaming',
          }),
        ],
      }),
    )
  })

  // ── 场景 7: turn failed → 保活，下一轮可继续 ─────────────────────
  it('turn failed: keeps the client open and accepts the next turn', async () => {
    const { listeners, turnStart, clientClose, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })

    const session = new CodexRuntimeSession({
      sessionId: 468382,
      client: mock as never,
      threadId: 'thread-1',
    })
    const messages = session.messages()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'task 1' })
    const startedOutput = await nextBusinessOutput(messages)
    expect(startedOutput.value).toEqual(
      expect.objectContaining({ raw: expect.objectContaining({ method: 'turn/started' }) }),
    )
    const failedOutput = nextBusinessOutput(messages)
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'failed', error: { message: '402 quota exceeded' } },
    })

    expect((await failedOutput).value).toEqual(expect.objectContaining({ rawContentType: 'error' }))
    expect(clientClose).not.toHaveBeenCalled()

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'task 2' })).resolves.toEqual(
      {
        disposition: 'accepted',
      },
    )
    expect(turnStart).toHaveBeenCalledTimes(2)
    expect(turnStart.mock.calls[1][0]).toMatchObject({ threadId: 'thread-1' })

    await session.close()
  })

  describe('unfinished command continuation', () => {
    it('attaches one continuation prompt when a completed turn still has a running command', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 218957,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'item/started', {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'sleep 60',
            cwd: '/tmp/project',
            processId: '37814',
            status: 'inProgress',
          },
        })
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations[0]).toContain('请继续完成刚才的工作')
      expect(continuations[0]).toContain('sessionId: 37814')
      expect(continuations[0]).toContain('sleep 60')
    })

    it('continues again when the continuation turn starts another unfinished command', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart
        .mockResolvedValueOnce({
          turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
        })
        .mockResolvedValueOnce({
          turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
        })
      const session = new CodexRuntimeSession({
        sessionId: 735945,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      fireNotification(notificationListeners, 'item/started', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'command-1',
          command: 'sleep 60',
          processId: '101',
          status: 'inProgress',
        },
      })
      fireNotification(notificationListeners, 'turn/completed', {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed', error: null },
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'continue work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'item/started', {
          threadId: 'thread-1',
          turnId: 'turn-2',
          item: {
            type: 'commandExecution',
            id: 'command-2',
            command: 'make test',
            processId: '202',
            status: 'inProgress',
          },
        })
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-2', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations).toHaveLength(2)
      expect(continuations[0]).toContain('sessionId: 101')
      expect(continuations[1]).toContain('sessionId: 202')
    })

    it('does not continue again when the continuation turn starts no new command', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart
        .mockResolvedValueOnce({
          turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
        })
        .mockResolvedValueOnce({
          turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
        })
      const session = new CodexRuntimeSession({
        sessionId: 167469,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      fireNotification(notificationListeners, 'item/started', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          type: 'commandExecution',
          id: 'command-1',
          command: 'sleep 60',
          processId: '101',
          status: 'inProgress',
        },
      })
      fireNotification(notificationListeners, 'turn/completed', {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed', error: null },
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'continue work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-2', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations).toHaveLength(1)
      expect(continuations[0]).toContain('sessionId: 101')
    })

    it('does not attach continuation when the command completed before the turn', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 648134,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'item/started', {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'sleep 1',
            processId: '100',
            status: 'inProgress',
          },
        })
        fireNotification(notificationListeners, 'item/completed', {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'sleep 1',
            processId: '100',
            status: 'completed',
            exitCode: 0,
            aggregatedOutput: '',
          },
        })
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations).toHaveLength(0)
    })

    it('ignores command items that have no process id', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 354131,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'item/started', {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-approval',
            command: 'dangerous command',
            processId: null,
            status: 'inProgress',
          },
        })
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations).toHaveLength(0)
    })

    it('batches multiple running commands from the same turn into one continuation', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 713578,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      const outputs = await collectThenClose(session, () => {
        for (const [id, processId, command] of [
          ['command-1', '101', 'sleep 10'],
          ['command-2', '102', 'make test'],
        ]) {
          fireNotification(notificationListeners, 'item/started', {
            threadId: 'thread-1',
            turnId: 'turn-1',
            item: { type: 'commandExecution', id, command, processId, status: 'inProgress' },
          })
        }
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations[0]).toContain('sessionId: 101')
      expect(continuations[0]).toContain('sessionId: 102')
      expect(continuations[0]).toContain('sleep 10')
      expect(continuations[0]).toContain('make test')
    })

    it('clears unfinished commands without continuation when the turn is interrupted', async () => {
      const { notificationListeners, turnStart, mock } = makeMockClient()
      turnStart.mockResolvedValueOnce({
        turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
      })
      const session = new CodexRuntimeSession({
        sessionId: 854129,
        client: mock as never,
        threadId: 'thread-1',
      })

      await session.prompt({ inputId: crypto.randomUUID(), text: 'start work' })
      const outputs = await collectThenClose(session, () => {
        fireNotification(notificationListeners, 'item/started', {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'sleep 60',
            processId: '103',
            status: 'inProgress',
          },
        })
        fireNotification(notificationListeners, 'turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'interrupted', error: null },
        })
      })

      const continuations = continuationTexts(outputs)
      expect(continuations).toHaveLength(0)
    })
  })

  // ── 场景 8: pre-start buffer 保留 continuation turn ─────────────
  it('pre-start buffer: projects continuation command notifications', async () => {
    const { listeners, turnStart, mock } = makeMockClient()

    let resolveStart: (v: unknown) => void = () => {}
    turnStart.mockReturnValue(
      new Promise((r) => {
        resolveStart = r
      }),
    )

    const session = new CodexRuntimeSession({
      sessionId: 7264,
      client: mock as never,
      threadId: 'thread-1',
    })

    const promptPromise = session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })

    fireEvent(listeners, 'item/completed', {
      item: {
        type: 'commandExecution',
        id: 'command-pre',
        command: 'printf pre-start',
        aggregatedOutput: 'pre-start output',
        exitCode: 0,
        status: 'completed',
      },
      threadId: 'thread-1',
      turnId: 'continuation-turn',
    })

    const collected: unknown[] = []
    const collectDone = new Promise<unknown[]>((resolve) => {
      void (async () => {
        for await (const msg of session.messages()) {
          collected.push(msg)
        }
        resolve(collected)
      })()
    })

    resolveStart({ turn: { id: 'controlled-turn', status: 'inProgress', items: [] } })
    await promptPromise

    await new Promise((r) => setTimeout(r, 10))
    await session.close()

    const outputs = await collectDone
    expect(outputs).toContainEqual({
      raw: expect.objectContaining({
        method: 'item/completed',
        params: expect.objectContaining({
          turnId: 'continuation-turn',
          item: expect.objectContaining({ id: 'command-pre' }),
        }),
      }),
      normalized: [
        expect.objectContaining({ type: 'assistant' }),
        expect.objectContaining({ type: 'user' }),
      ],
      rawContentType: 'thread_item',
    })
  })

  // ── 场景 9: fast turn completed in pre-start → complete ────────
  it('fast turn: pre-start completed finishes the turn', async () => {
    const { listeners, turnStart, getUnsubCallCount, mock } = makeMockClient()

    let resolveStart: (v: unknown) => void = () => {}
    turnStart.mockReturnValue(
      new Promise((r) => {
        resolveStart = r
      }),
    )

    const session = new CodexRuntimeSession({
      sessionId: 491589,
      client: mock as never,
      threadId: 'thread-1',
    })

    const promptPromise = session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })

    // Fast turn: fire completed event before start resolves
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-pre', status: 'completed', error: null },
    })

    const unsubCallsBefore = getUnsubCallCount()

    // Resolve start — replay should finish the locally controlled turn
    resolveStart({ turn: { id: 'turn-pre', status: 'inProgress', items: [] } })
    await promptPromise

    // Notification capture is session-wide; a fast turn completion needs no per-turn unsubscribe.
    expect(getUnsubCallCount()).toBe(unsubCallsBefore)

    // Session should be idle after completed fast turn
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })
    const r2 = await session.prompt({ inputId: crypto.randomUUID(), text: 'task 2' })
    expect(r2).toEqual({ disposition: 'accepted' })
    expect(turnStart).toHaveBeenCalledTimes(2)

    session.close().catch(() => {})
  })

  it('uses the latest request context instead of cumulative thread token usage', async () => {
    const { notificationListeners, mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 504097,
      client: mock as never,
      threadId: 'thread-1',
      model: 'gpt-5-codex',
    })

    fireNotification(notificationListeners, 'thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: {
        total: {
          totalTokens: 803106,
          inputTokens: 110000,
          cachedInputTokens: 30000,
          outputTokens: 5000,
          reasoningOutputTokens: 5000,
        },
        last: {
          totalTokens: 92559,
          inputTokens: 900,
          cachedInputTokens: 0,
          outputTokens: 100,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: 258400,
      },
    })

    await expect(session.getContextUsage()).resolves.toEqual({
      status: 'available',
      level: 'full',
      usage: {
        totalTokens: 92559,
        maxTokens: 258400,
        rawMaxTokens: 258400,
        percentage: (92559 / 258400) * 100,
        source: 'codex.thread/tokenUsage/updated',
      },
    })
  })

  it('does not present cumulative usage when the app-server omits latest request usage', async () => {
    const { notificationListeners, mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 837674,
      client: mock as never,
      threadId: 'thread-1',
    })

    fireNotification(notificationListeners, 'thread/tokenUsage/updated', {
      threadId: 'thread-1',
      tokenUsage: {
        total: { totalTokens: 803106 },
        modelContextWindow: 258400,
      },
    })

    await expect(session.getContextUsage()).resolves.toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: 'Codex 尚未上报上下文窗口用量。',
    })
  })

  it('keeps the resumed thread latest context usage from the pre-session notification buffer', async () => {
    const { mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 439579,
      client: mock as never,
      threadId: 'thread-1',
      pendingNotifications: [
        {
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thread-1',
            turnId: 'turn-before-session',
            tokenUsage: {
              total: { totalTokens: 100000 },
              last: { totalTokens: 1000 },
              modelContextWindow: 200000,
            },
          },
        },
      ],
    })

    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 1000, maxTokens: 200000, percentage: 0.5 },
    })
  })

  it('does not accept context usage from another thread', async () => {
    const { notificationListeners, mock } = makeMockClient()
    const session = new CodexRuntimeSession({
      sessionId: 657406,
      client: mock as never,
      threadId: 'thread-1',
    })

    fireNotification(notificationListeners, 'thread/tokenUsage/updated', {
      threadId: 'thread-2',
      turnId: 'turn-1',
      tokenUsage: {
        total: { totalTokens: 120000 },
        last: { totalTokens: 1000 },
        modelContextWindow: 200000,
      },
    })

    await expect(session.getContextUsage()).resolves.toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: 'Codex 尚未上报上下文窗口用量。',
    })
  })
})

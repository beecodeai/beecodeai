import { describe, expect, it, vi } from 'vitest'
import { toSDKMessage } from '../../../src/runtime/types'
import {
  appendWorkerFailureTerminal,
  WorkerSession,
} from '../../../src/runtime/worker/worker-session'

describe('WorkerSession', () => {
  it('carries a circuit-breaker notice through the worker failure terminal', () => {
    const append = vi.fn(() => ({ committedThrough: 3 }))
    appendWorkerFailureTerminal({
      writer: { append } as never,
      runtimeType: 'claude',
      error: new Error('close timed out'),
      code: 'RUNTIME_WORKER_CLOSE_FAILED',
      message: 'runtime close failed',
      notice: '⚠️ 系统提醒：pids 触顶',
    })

    const [raw, normalized] = append.mock.calls[0] as unknown as [
      { content: string },
      Array<{ content: string }>,
    ]
    expect(raw.content).toContain('"notice":"⚠️ 系统提醒：pids 触顶"')
    expect(normalized[0].content).toContain('"notice":"⚠️ 系统提醒：pids 触顶"')
  })

  it('writes a supplied close notice into the normalized terminal', async () => {
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'pi-1',
        messages: async function* () {},
        close: vi.fn(async () => {}),
      } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.close({
      closeInfo: {
        closeCause: 'resource_killed',
        status: 'turn-running',
        lastActiveAt: 1,
        lastRuntimeOutputAt: 1,
      },
      details: { notice: '⚠️ 系统提醒：pids 触顶' },
    })

    const normalized = writer.append.mock.calls[0][1] as Array<{ content: string }>
    expect(normalized[0].content).toContain('"notice":"⚠️ 系统提醒：pids 触顶"')
  })

  it('carries the close cause into the failure terminal without hiding the error', async () => {
    const closeError = new Error('DeepSeek Harness shutdown 超时（10000ms）')
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'dsh-1',
        messages: async function* () {},
        close: vi.fn(async () => {
          throw closeError
        }),
      } as never,
      runtimeType: 'deepseekharness',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await expect(
      worker.close({
        closeInfo: {
          closeCause: 'idle_timeout',
          status: 'idle',
          lastActiveAt: 1,
          lastRuntimeOutputAt: 1,
        },
      }),
    ).rejects.toBe(closeError)

    const [raw, normalized] = writer.append.mock.calls[0] as unknown as [
      { content: string },
      Array<{ content: string }>,
    ]
    expect(JSON.parse(raw.content)).toMatchObject({
      reason: 'dead',
      code: 'RUNTIME_WORKER_CLOSE_FAILED',
      closeCause: 'idle_timeout',
    })
    expect(JSON.parse(normalized[0].content)).toMatchObject({
      reason: 'dead',
      code: 'RUNTIME_WORKER_CLOSE_FAILED',
      closeCause: 'idle_timeout',
    })
  })

  it('requires an explicit managed runtime type instead of using a hidden default', () => {
    expect(
      () =>
        new WorkerSession({
          session: {} as never,
          writer: {} as never,
          notifyCommitted: vi.fn(),
        } as never),
    ).toThrow(/runtimeType/)
  })

  it('durably writes the user prompt before invoking the Runtime and returns acceptance unchanged', async () => {
    const order: string[] = []
    const writer = {
      append: vi.fn(() => {
        order.push('write')
        return { committedThrough: 7 }
      }),
    }
    const session = {
      runtimeSessionId: 'pi-1',
      prompt: vi.fn(async () => {
        order.push('prompt')
        return { disposition: 'accepted' as const }
      }),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted,
    })

    await expect(worker.input({ inputId: 'test-input', text: 'first prompt' })).resolves.toEqual({
      disposition: 'accepted',
    })
    // 不再乐观落 TurnStarted：prompt() 只回答接受，故写入顺序为 写→prompt
    expect(order).toEqual(['write', 'prompt'])
    expect(notifyCommitted).toHaveBeenCalledWith(7)
  })

  it('does not call the Runtime when persisting the user prompt fails', async () => {
    const session = { runtimeSessionId: 'pi-1', prompt: vi.fn() }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'pi',
      writer: {
        append: vi.fn(() => {
          throw new Error('disk full')
        }),
      } as never,
      notifyCommitted: vi.fn(),
    })

    await expect(
      worker.input({ inputId: 'test-input', text: 'must remain durable' }),
    ).rejects.toThrow('disk full')
    expect(session.prompt).not.toHaveBeenCalled()
  })

  it('consumes Runtime output into raw and normalized rows and notifies the committed watermark', async () => {
    async function* messages() {
      yield {
        raw: { type: 'message_update', delta: 1n },
        rawContentType: 'durable_event' as const,
        normalized: [{ type: 'assistant', message: { role: 'assistant', content: 'hello' } }],
      }
    }
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 2 }),
      close: vi.fn(),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'pi-1',
        messages,
        close: vi.fn(),
      } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted,
    })

    await worker.startOutputConsumer()

    expect(writer.append).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'durable_event', content: expect.any(String) }),
      [expect.objectContaining({ contentType: 'sdk_message' })],
    )
    expect(JSON.parse(writer.append.mock.calls[0][0].content)).toMatchObject({
      type: 'message_update',
      delta: '__bigint__:1',
    })
    expect(notifyCommitted).toHaveBeenCalledWith(2)
  })

  it('folds ContinuationRequested into TurnEnded and clears it on every terminal', async () => {
    async function* messages() {
      yield {
        raw: { type: 'TurnStarted' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      yield {
        raw: { type: 'ContinuationRequested', text: 'continue 1' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      yield {
        raw: { type: 'message_update', delta: 1n },
        rawContentType: 'durable_event' as const,
        normalized: [{ type: 'result', subtype: 'success', is_error: false }],
      }
      // 终态之后到达的续跑信号不得串到下一轮。
      yield {
        raw: { type: 'ContinuationRequested', text: 'stale' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      yield {
        raw: { type: 'message_update', delta: 2n },
        rawContentType: 'durable_event' as const,
        normalized: [{ type: 'result', subtype: 'error_during_execution', is_error: true }],
      }
    }
    let seq = 0
    const writer = { append: vi.fn(() => ({ committedThrough: ++seq })) }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'codex-1', messages } as never,
      runtimeType: 'codex',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.startOutputConsumer()

    const turnEndedFacts = writer.append.mock.calls
      .map(([raw]: [{ content: string }, unknown]) => JSON.parse(raw.content))
      .filter((content: { type?: string }) => content.type === 'TurnEnded')
    expect(turnEndedFacts).toHaveLength(2)
    expect(turnEndedFacts[0]).toMatchObject({
      outcome: 'completed',
      continuationPrompt: 'continue 1',
    })
    expect(turnEndedFacts[1]).toMatchObject({ outcome: 'turn-error' })
    expect(turnEndedFacts[1]).not.toHaveProperty('continuationPrompt')
  })

  it('persists exotic normalized data with explicit serialization markers instead of dropping raw', async () => {
    const circular: Record<string, unknown> = { value: 2n }
    circular.self = circular
    async function* messages() {
      yield {
        raw: { type: 'unknown', payload: Buffer.from('raw') },
        rawContentType: 'unknown' as const,
        normalized: [circular as never],
      }
    }
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 2 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'pi-1', messages } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.startOutputConsumer()

    expect(JSON.parse(writer.append.mock.calls[0][0].content)).toEqual({
      type: 'unknown',
      payload: '__base64__:cmF3',
    })
    expect(JSON.parse(writer.append.mock.calls[0][1][0].content)).toEqual({
      value: '__bigint__:2',
      self: '__circular__:Object',
    })
  })

  it('close drains output, writes the final terminal fact, closes the writer, and returns its watermark', async () => {
    let releaseOutput!: () => void
    async function* messages() {
      await new Promise<void>((resolve) => {
        releaseOutput = resolve
      })
      yield { raw: { type: 'late' }, rawContentType: 'durable_event' as const, normalized: [] }
    }
    let seq = 0
    const writer = {
      append: vi.fn(() => ({ committedThrough: ++seq })),
      close: vi.fn(),
    }
    const session = {
      runtimeSessionId: 'pi-1',
      messages,
      close: vi.fn(async () => releaseOutput()),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted,
    })
    const consumer = worker.startOutputConsumer()

    await expect(worker.close()).resolves.toEqual({ committedThrough: 2 })
    await consumer

    expect(writer.append.mock.calls[0][0]).toMatchObject({ contentType: 'durable_event' })
    expect(writer.append.mock.calls[1][0]).toMatchObject({ contentType: 'control_fact' })
    expect(writer.append.mock.calls[1][1]).toEqual([
      expect.objectContaining({ contentType: 'SessionTerminated' }),
    ])
    expect(writer.close).toHaveBeenCalledOnce()
    // The close response is the final-watermark barrier. Sending the terminal
    // through messageCommitted as well would let the daemon tear down its reader
    // before it can validate the /api/worker/close response.
    expect(notifyCommitted.mock.calls.map(([watermark]) => watermark)).toEqual([1])
  })

  it.each([
    'pi',
    'kimicode',
    'opencode',
    'mimocode',
    'goose',
    'qwencode',
    'codebuddy',
    'claude',
    'codex',
  ])(
    '%s close interrupts an active turn and persists its terminal before native close',
    async (runtimeType) => {
      let releaseInterruptedTurn!: () => void
      let releaseMessages!: () => void
      const interrupted = new Promise<void>((resolve) => {
        releaseInterruptedTurn = resolve
      })
      const closed = new Promise<void>((resolve) => {
        releaseMessages = resolve
      })
      const order: string[] = []
      async function* messages() {
        yield {
          raw: { type: 'TurnStarted' },
          normalized: [],
          rawContentType: 'control_fact' as const,
        }
        await interrupted
        yield {
          raw: { type: 'turn/interrupted' },
          rawContentType: 'durable_event' as const,
          normalized: [{ type: 'result', subtype: 'success', is_error: false }],
        }
        await closed
      }
      let seq = 0
      const writer = {
        append: vi.fn(() => {
          const labels = [
            'user_prompt',
            'TurnStarted',
            'turn/interrupted',
            'TurnEnded',
            'SessionTerminated',
          ]
          order.push(labels[seq])
          return { committedThrough: ++seq }
        }),
        close: vi.fn(() => order.push('writer-close')),
      }
      const session = {
        runtimeSessionId: 'pi-1',
        messages,
        prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
        interrupt: vi.fn(async () => {
          order.push('interrupt')
          releaseInterruptedTurn()
        }),
        close: vi.fn(async () => {
          order.push('native-close')
          releaseMessages()
        }),
      }
      const worker = new WorkerSession({
        session: session as never,
        runtimeType,
        writer: writer as never,
        notifyCommitted: vi.fn().mockResolvedValue(undefined),
      })
      worker.startOutputConsumer()
      await worker.input({ inputId: 'w:close', text: 'long turn' })
      await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(2))

      await expect(
        worker.close({
          closeInfo: {
            closeCause: 'task_lifecycle',
            status: 'turn-running',
            lastActiveAt: 10,
            lastTurnAt: 9,
            lastRuntimeOutputAt: 8,
          },
          details: { source: 'task-close' },
        }),
      ).resolves.toEqual({ committedThrough: 5 })

      expect(order).toEqual([
        'user_prompt',
        'TurnStarted',
        'interrupt',
        'turn/interrupted',
        'TurnEnded',
        'native-close',
        'SessionTerminated',
        'writer-close',
      ])
      expect(JSON.parse(writer.append.mock.calls[4][0].content)).toEqual({
        type: 'SessionTerminated',
        reason: 'closed',
        closeInfo: {
          closeCause: 'task_lifecycle',
          status: 'turn-running',
          lastActiveAt: 10,
          lastTurnAt: 9,
          lastRuntimeOutputAt: 8,
        },
        details: { source: 'task-close' },
      })
    },
  )

  it('falls back to a dead terminal when the graceful drain exceeds its bound', async () => {
    let releaseMessages!: () => void
    const closed = new Promise<void>((resolve) => {
      releaseMessages = resolve
    })
    async function* messages() {
      yield {
        raw: { type: 'TurnStarted' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      // interrupt 不让 turn 收口；只有 native close 才结束输出流。
      await closed
    }
    const writer = { append: vi.fn(() => ({ committedThrough: 3 })), close: vi.fn() }
    const session = {
      runtimeSessionId: 'pi-1',
      messages,
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => releaseMessages()),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
      closeTurnDrainTimeoutMs: 30,
    })
    worker.startOutputConsumer()
    await worker.input({ inputId: 'w:drain', text: 'long turn' })
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(2))

    await expect(
      worker.close({
        closeInfo: {
          closeCause: 'task_lifecycle',
          status: 'turn-running',
          lastActiveAt: 10,
          lastTurnAt: 9,
          lastRuntimeOutputAt: 8,
        },
      }),
    ).rejects.toThrow('active turn graceful drain timed out')

    const terminalCall = writer.append.mock.calls.find(
      ([raw]) => JSON.parse(raw.content).type === 'SessionTerminated',
    )
    expect(terminalCall).toBeDefined()
    expect(JSON.parse(terminalCall![0].content)).toMatchObject({
      type: 'SessionTerminated',
      reason: 'dead',
      code: 'RUNTIME_WORKER_CLOSE_FAILED',
      inFlightTurnId: expect.any(Number),
    })
  })

  it('treats an unsettled interrupt as a clean close (adapter hands the turn to close)', async () => {
    let releaseMessages!: () => void
    const closed = new Promise<void>((resolve) => {
      releaseMessages = resolve
    })
    async function* messages() {
      yield {
        raw: { type: 'TurnStarted' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      // 适配器停不下 turn（settled=false）：只有 native close 结束输出流。
      await closed
    }
    const writer = { append: vi.fn(() => ({ committedThrough: 3 })), close: vi.fn() }
    const session = {
      runtimeSessionId: 'codebuddy-1',
      messages,
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => ({ settled: false })),
      close: vi.fn(async () => releaseMessages()),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'codebuddy',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
      closeTurnDrainTimeoutMs: 30,
    })
    worker.startOutputConsumer()
    await worker.input({ inputId: 'w:unsettled', text: 'starting turn' })
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(2))

    // 关闭时适配器已声明「停不下来」，close 直接收口，不应把正常关闭记成失败。
    await expect(
      worker.close({
        closeInfo: {
          closeCause: 'task_lifecycle',
          status: 'turn-running',
          lastActiveAt: 10,
          lastTurnAt: 9,
          lastRuntimeOutputAt: 8,
        },
      }),
    ).resolves.toBeDefined()
    expect(session.interrupt).toHaveBeenCalledWith({ forClose: true })
    expect(session.close).toHaveBeenCalled()

    const terminalCall = writer.append.mock.calls.find(
      ([raw]) => JSON.parse(raw.content).type === 'SessionTerminated',
    )
    expect(terminalCall).toBeDefined()
    expect(JSON.parse(terminalCall![0].content)).toMatchObject({
      type: 'SessionTerminated',
      reason: 'closed',
    })
  })

  it('interrupt waits until the active turn terminal is durable', async () => {
    let releaseInterruptedTurn!: () => void
    const interrupted = new Promise<void>((resolve) => {
      releaseInterruptedTurn = resolve
    })
    async function* messages() {
      yield {
        raw: { type: 'TurnStarted' },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      await interrupted
      yield {
        raw: { type: 'turn/interrupted' },
        rawContentType: 'sdk_message' as const,
        normalized: [
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            terminal_reason: 'aborted_streaming',
          },
        ],
      }
    }
    let seq = 0
    const writer = {
      append: vi.fn(() => ({ committedThrough: ++seq })),
      close: vi.fn(),
    }
    let releaseTurnEndedCommit!: () => void
    const turnEndedCommit = new Promise<void>((resolve) => {
      releaseTurnEndedCommit = resolve
    })
    const notifyCommitted = vi.fn(async (committedThrough: number) => {
      // 第 4 次提交是 TurnEnded 事实（1=user_prompt、2=TurnStarted、3=turn/interrupted 原始输出）
      if (committedThrough === 4) await turnEndedCommit
    })
    const session = {
      runtimeSessionId: 'opencode-1',
      messages,
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => {
        releaseInterruptedTurn()
        return { settled: true }
      }),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'codebuddy',
      writer: writer as never,
      notifyCommitted,
    })
    worker.startOutputConsumer()
    await worker.input({ inputId: 'w:interrupt', text: 'long turn' })
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(2))

    let interruptResolved = false
    const interrupting = (worker as unknown as { interrupt(): Promise<void> })
      .interrupt()
      .then(() => {
        interruptResolved = true
      })
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(4))
    expect(interruptResolved).toBe(false)
    releaseTurnEndedCommit()
    await interrupting

    expect(writer.append.mock.calls.map(([raw]) => raw.contentType)).toEqual([
      'user_prompt',
      'control_fact',
      'sdk_message',
      'control_fact',
    ])
    expect(
      writer.append.mock.calls.filter(
        ([raw]) =>
          raw.contentType === 'control_fact' && JSON.parse(raw.content).type === 'TurnEnded',
      ),
    ).toHaveLength(1)
    expect(JSON.parse(writer.append.mock.calls[3][0].content)).toEqual({
      type: 'TurnEnded',
      outcome: 'completed',
      interrupted: true,
      turnId: 1,
    })
  })

  it('interrupts a background subagent when no turn is active, without waiting for a turn terminal', async () => {
    async function* messages() {
      yield {
        raw: { type: 'SubagentActivityChanged', active: true },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      // 父 turn 已结束、子代理仍在跑：输出流不再产 turn 终态。
      await new Promise<void>(() => undefined)
    }
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const session = {
      runtimeSessionId: 'dsh-1',
      messages,
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => {}),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'deepseekharness',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer()
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(1))

    // 没有 turnTerminal 可等：必须立即返回并调用适配器中断。
    await expect(worker.interrupt()).resolves.toEqual({ settled: true })
    expect(session.interrupt).toHaveBeenCalledOnce()
  })

  it('interrupts a background job when no turn is active, without waiting for a turn terminal', async () => {
    async function* messages() {
      yield {
        raw: { type: 'JobActivityChanged', active: true },
        normalized: [],
        rawContentType: 'control_fact' as const,
      }
      // 父 turn 已结束、后台命令仍在跑：输出流不再产 turn 终态。
      await new Promise<void>(() => undefined)
    }
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const session = {
      runtimeSessionId: 'dsh-job-1',
      messages,
      prompt: vi.fn().mockResolvedValue({ disposition: 'accepted' }),
      interrupt: vi.fn(async () => {}),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'deepseekharness',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer()
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledTimes(1))

    // 没有 turnTerminal 可等：必须立即返回并调用适配器中断。
    await expect(worker.interrupt()).resolves.toEqual({ settled: true })
    expect(session.interrupt).toHaveBeenCalledOnce()
  })

  it('keeps interrupt a no-op for runtimes without background subagent activity', async () => {
    async function* messages() {
      await new Promise<void>(() => undefined)
    }
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const session = {
      runtimeSessionId: 'pi-1',
      messages,
      interrupt: vi.fn(async () => {}),
    }
    const worker = new WorkerSession({
      session: session as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer()

    await expect(worker.interrupt()).resolves.toEqual({ settled: true })
    expect(session.interrupt).not.toHaveBeenCalled()
  })

  it('writes a durable TurnEnded control fact after a Runtime result message', async () => {
    async function* messages() {
      yield {
        raw: { type: 'turn_end' },
        rawContentType: 'durable_event' as const,
        normalized: [{ type: 'result', subtype: 'success', is_error: false }],
      }
    }
    const writer = {
      append: vi
        .fn()
        .mockReturnValueOnce({ committedThrough: 2 })
        .mockReturnValueOnce({ committedThrough: 3 }),
      close: vi.fn(),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'pi-1', messages } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted,
    })

    await worker.startOutputConsumer()

    expect(writer.append).toHaveBeenCalledTimes(2)
    expect(writer.append.mock.calls[1]).toEqual([
      expect.objectContaining({
        contentType: 'control_fact',
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      }),
      [],
    ])
    expect(notifyCommitted.mock.calls.map(([watermark]) => watermark)).toEqual([2, 3])
  })

  it.each([
    ['deepseekharness', 'aborted_streaming'],
    ['deepseekharness', 'aborted_tools'],
    ['pi', 'aborted_streaming'],
    ['pi', 'aborted_tools'],
    ['claude', 'aborted_streaming'],
    ['claude', 'aborted_tools'],
    ['codex', 'aborted_streaming'],
    ['codex', 'aborted_tools'],
    ['codebuddy', 'aborted_streaming'],
    ['codebuddy', 'aborted_tools'],
    ['opencode', 'aborted_streaming'],
    ['opencode', 'aborted_tools'],
    ['goose', 'aborted_streaming'],
    ['goose', 'aborted_tools'],
    ['kimicode', 'aborted_streaming'],
    ['kimicode', 'aborted_tools'],
    ['mimocode', 'aborted_streaming'],
    ['mimocode', 'aborted_tools'],
    ['qwencode', 'aborted_streaming'],
    ['qwencode', 'aborted_tools'],
  ] as const)(
    'marks a %s %s result as an interrupted durable turn regardless of runtime',
    async (runtimeType, terminalReason) => {
      async function* messages() {
        yield {
          raw: { type: 'agent_settled' },
          rawContentType: 'durable_event' as const,
          normalized: [
            {
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: terminalReason,
            },
          ],
        }
      }
      const writer = {
        append: vi.fn().mockReturnValue({ committedThrough: 1 }),
        close: vi.fn(),
      }
      const worker = new WorkerSession({
        session: { runtimeSessionId: `${runtimeType}-1`, messages } as never,
        runtimeType,
        writer: writer as never,
        notifyCommitted: vi.fn().mockResolvedValue(undefined),
      })

      await worker.startOutputConsumer()

      expect(JSON.parse(writer.append.mock.calls[1][0].content)).toEqual({
        type: 'TurnEnded',
        outcome: 'completed',
        interrupted: true,
      })
    },
  )

  it('does not treat an API error result as an interrupted turn', async () => {
    async function* messages() {
      yield {
        raw: { type: 'result' },
        rawContentType: 'sdk_message' as const,
        normalized: [
          {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['provider 500'],
          },
        ],
      }
    }
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 1 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'claude-error-1', messages } as never,
      runtimeType: 'claude',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.startOutputConsumer()

    expect(JSON.parse(writer.append.mock.calls[1][0].content)).toEqual({
      type: 'TurnEnded',
      outcome: 'turn-error',
      errorMessage: 'provider 500',
    })
  })

  it('writes Kimi successful results as completed turns through the shared normalizer', async () => {
    async function* messages() {
      yield {
        raw: { type: 'turn.ended' },
        rawContentType: 'aggregated_text' as const,
        normalized: [toSDKMessage({ type: 'result', status: 'success', text: 'done' })],
      }
    }
    const writer = {
      append: vi
        .fn()
        .mockReturnValueOnce({ committedThrough: 2 })
        .mockReturnValueOnce({ committedThrough: 3 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'kimi-native-1', messages } as never,
      runtimeType: 'kimicode',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.startOutputConsumer()

    expect(writer.append.mock.calls[0][0]).toMatchObject({ runtimeType: 'kimicode' })
    expect(writer.append.mock.calls[1][0]).toMatchObject({
      runtimeType: 'kimicode',
      content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
    })
  })

  it('writes Kimi failed results as turn-error through the shared normalizer', async () => {
    async function* messages() {
      yield {
        raw: { type: 'turn.ended', error: 'provider rejected request' },
        rawContentType: 'error' as const,
        normalized: [
          toSDKMessage({
            type: 'result',
            status: 'error',
            text: 'provider rejected request',
          }),
        ],
      }
    }
    const writer = {
      append: vi
        .fn()
        .mockReturnValueOnce({ committedThrough: 2 })
        .mockReturnValueOnce({ committedThrough: 3 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'kimi-native-1', messages } as never,
      runtimeType: 'kimicode',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.startOutputConsumer()

    expect(JSON.parse(writer.append.mock.calls[1][0].content)).toEqual({
      type: 'TurnEnded',
      outcome: 'turn-error',
      errorMessage: 'provider rejected request',
    })
  })

  it('persists an event-stream failure terminal and releases the writer lease', async () => {
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 2 }),
      close: vi.fn(),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'pi-1', close: vi.fn() } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted,
    })

    await expect(worker.fail(new Error('Runtime event stream broke'))).resolves.toEqual({
      committedThrough: 2,
    })

    expect(writer.append).toHaveBeenCalledWith(
      expect.objectContaining({
        contentType: 'control_fact',
        content: expect.stringContaining('Runtime event stream broke'),
      }),
      [expect.objectContaining({ contentType: 'SessionTerminated' })],
    )
    expect(writer.close).toHaveBeenCalledOnce()
  })

  it('coalesces concurrent fatal cleanup into one terminal and one writer close', async () => {
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 2 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: { runtimeSessionId: 'pi-1', close: vi.fn() } as never,
      runtimeType: 'pi',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await Promise.all([worker.fail(new Error('first')), worker.fail(new Error('second'))])

    expect(writer.append).toHaveBeenCalledOnce()
    expect(writer.close).toHaveBeenCalledOnce()
  })

  it('drains the output consumer before closing the writer when runtime close fails', async () => {
    let releaseOutput!: () => void
    let releaseConsumer!: () => void
    const outputReady = new Promise<void>((resolve) => {
      releaseOutput = resolve
    })
    const consumerRelease = new Promise<void>((resolve) => {
      releaseConsumer = resolve
    })
    async function* messages() {
      await outputReady
      yield { raw: { type: 'late' }, rawContentType: 'durable_event' as const, normalized: [] }
      // Hold the consumer open after it persisted one output so close() still has to
      // wait for the consumer before it can close the writer.
      await consumerRelease
    }
    const cleanupError = new Error('mimo server close failed')
    const writer = {
      append: vi.fn().mockReturnValue({ committedThrough: 1 }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'mimo-1',
        messages,
        close: vi.fn(async () => {
          releaseOutput()
          await Promise.resolve()
          throw cleanupError
        }),
      } as never,
      runtimeType: 'mimocode',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })
    worker.startOutputConsumer()

    const closing = worker.close()
    const closeOutcome = closing.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    )
    await vi.waitFor(() => expect(writer.append).toHaveBeenCalledOnce())

    await expect(
      Promise.race([
        closeOutcome,
        new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
      ]),
    ).resolves.toBe('pending')
    expect(writer.close).not.toHaveBeenCalled()

    releaseConsumer()
    await expect(closing).rejects.toBe(cleanupError)
    expect(writer.close).toHaveBeenCalledOnce()
  })

  it('closes the writer when both closed and failure terminal persistence fail', async () => {
    const diskError = new Error('terminal disk write failed')
    const writer = {
      append: vi.fn(() => {
        throw diskError
      }),
      close: vi.fn(),
    }
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'mimo-1',
        close: vi.fn().mockResolvedValue(undefined),
      } as never,
      runtimeType: 'mimocode',
      writer: writer as never,
      notifyCommitted: vi.fn(),
    })

    await expect(worker.close()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.length === 2 &&
        error.errors.every((item) => item === diskError),
    )
    expect(writer.append).toHaveBeenCalledTimes(2)
    expect(writer.close).toHaveBeenCalledOnce()
  })

  it('writes the root cause as a dead terminal when the close itself succeeds', async () => {
    const writer = { append: vi.fn(() => ({ committedThrough: 1 })), close: vi.fn() }
    const worker = new WorkerSession({
      session: {
        runtimeSessionId: 'dsh-2',
        messages: async function* () {},
        close: vi.fn(async () => {}),
      } as never,
      runtimeType: 'deepseekharness',
      writer: writer as never,
      notifyCommitted: vi.fn().mockResolvedValue(undefined),
    })

    await worker.close({
      failure: {
        code: 'RUNTIME_WORKER_SESSION_FAILED',
        message: 'prompt() failed: DeepSeek Harness session/prompt 超时（3000ms）',
      },
    })

    const [raw, normalized] = writer.append.mock.calls[0] as unknown as [
      { kind: string; content: string },
      Array<{ content: string }>,
    ]
    // 关闭干净也必须落 dead 终态，且 message/code 用根因，不能退化成 closed。
    expect(raw.kind).toBe('raw')
    expect(raw.content).toContain('"reason":"dead"')
    expect(raw.content).toContain('"code":"RUNTIME_WORKER_SESSION_FAILED"')
    expect(raw.content).toContain('session/prompt 超时（3000ms）')
    expect(raw.content).not.toContain('"reason":"closed"')
    expect(normalized[0].content).toContain('"reason":"dead"')
  })

  it('omits the cause field when the failure terminal has no error', () => {
    const append = vi.fn(() => ({ committedThrough: 1 }))
    expect(() =>
      appendWorkerFailureTerminal({
        writer: { append } as never,
        runtimeType: 'deepseekharness',
        error: undefined,
        code: 'RUNTIME_WORKER_SESSION_FAILED',
        message: 'prompt() failed: 超时（3000ms）',
      }),
    ).not.toThrow()

    const [raw] = append.mock.calls[0] as unknown as [{ content: string }]
    expect(raw.content).toContain('"reason":"dead"')
    expect(raw.content).not.toContain('"cause"')
  })
})

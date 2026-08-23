/**
 * OpenCodeRuntimeSession SSE pump 回归测试
 *
 * 用 fake V2 client 模拟 SSE 流，验证 step.ended 事件经
 * converter → toSDKMessage → pushOutput → LongLivedSession 完整链路后
 * 触发 onTurnEnd({ status: 'completed' })。
 *
 * 旧实现（缺少 toSDKMessage 转换）此测试必然失败，因为 normalized
 * 中的 result 消息缺 subtype/is_error 字段，LongLivedSession 会误报 turn-error。
 *
 * 2025-07-13: 新增 SSE parse 失败存储 + abort 在途事件不丢的回归测试。
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeInput,
  RuntimeOutput,
} from '../../../src/runtime/interface'
import { OpenCodeRuntimeSession } from '../../../src/runtime/opencode/OpenCodeRuntimeSession'
import { LongLivedSession } from '../../../src/session/sdk-adapter'

/**
 * 可控的伪 SSE 流：支持外部 push 事件，阻塞在 next() 直到有事件可消费。
 */
class MockSSEStream implements AsyncGenerator<unknown> {
  private queue: unknown[] = []
  private waiter: ((v: IteratorResult<unknown>) => void) | null = null
  private _closed = false

  push(event: unknown): void {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w({ value: event, done: false })
    } else {
      this.queue.push(event)
    }
  }

  async next(): Promise<IteratorResult<unknown>> {
    if (this.queue.length > 0) {
      return { value: this.queue.shift()!, done: false }
    }
    if (this._closed) {
      return { value: undefined, done: true }
    }
    return new Promise((resolve) => {
      this.waiter = resolve
    })
  }

  async return(): Promise<IteratorResult<unknown>> {
    this._closed = true
    this.waiter?.({ value: undefined, done: true })
    this.waiter = null
    return { value: undefined, done: true } as IteratorResult<unknown>
  }

  async throw(e: unknown): Promise<IteratorResult<unknown>> {
    this._closed = true
    throw e
  }

  [Symbol.asyncIterator](): AsyncGenerator<unknown> {
    return this
  }
}

function makeMockClient(stream: MockSSEStream, abortClosesStream = true) {
  return {
    v2: {
      session: {
        events: vi.fn((_params: unknown, options?: { signal?: AbortSignal }) => {
          if (abortClosesStream)
            options?.signal?.addEventListener(
              'abort',
              () => {
                // Let an event already queued at abort time drain before the fake transport closes.
                setTimeout(() => void stream.return(), 0)
              },
              { once: true },
            )
          return Promise.resolve({ stream })
        }),
        prompt: vi.fn().mockResolvedValue(undefined),
        interrupt: vi.fn().mockResolvedValue(undefined),
      },
    },
  }
}

function makeMockRuntimeSession(outputs: RuntimeOutput[]): IRuntimeSession {
  return {
    sessionId: 785379,
    async *messages() {
      for (const o of outputs) yield o
    },
    async prompt(_input: RuntimeInput): Promise<PromptResult> {
      return { disposition: 'started-turn' }
    },
    async interrupt() {},
    async close() {},
  }
}

// ─── 回归测试 ────────────────────────────────────────────────────

describe('OpenCodeRuntimeSession SSE pump → LongLivedSession 完整链路', () => {
  it('subscribes after the supplied durable history cursor when resuming', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    const session = new OpenCodeRuntimeSession({
      sessionId: 698588,
      opencodeSessionId: 'ses_resumed',
      eventsAfter: '102',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    await vi.waitFor(() =>
      expect(mockClient.v2.session.events).toHaveBeenCalledWith(
        { sessionID: 'ses_resumed', after: '102' },
        expect.any(Object),
      ),
    )
    await session.close()
  })

  it('L1 fixture: maps one V2 native turn to canonical text, paired tools, and one terminal', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    const session = new OpenCodeRuntimeSession({
      sessionId: 698589,
      opencodeSessionId: 'ses_l1_fixture',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })
    const messages = session.messages()

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalledOnce())
    await session.prompt({ text: 'inspect the fixture' })
    const nativeEvents = [
      {
        type: 'session.next.text.ended',
        data: { text: 'fixture answer' },
      },
      {
        type: 'session.next.tool.called',
        data: { callID: 'call-v2-1', tool: 'Read file', input: { path: 'README.md' } },
      },
      {
        type: 'session.next.tool.success',
        data: { callID: 'call-v2-1', content: [{ type: 'text', text: 'contents' }] },
      },
      {
        type: 'session.next.step.ended',
        data: { finish: 'stop' },
      },
    ]
    for (const event of nativeEvents) stream.push(event)

    const outputs: RuntimeOutput[] = []
    for (let index = 0; index < nativeEvents.length; index++) {
      const next = await messages.next()
      expect(next.done).toBe(false)
      outputs.push(next.value)
    }

    expect(outputs.map((output) => output.raw)).toEqual(nativeEvents)
    expect(outputs.every((output) => output.rawContentType === 'durable_event')).toBe(true)
    expect(outputs.flatMap((output) => output.normalized)).toEqual([
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'fixture answer' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-v2-1',
              name: 'Read file',
              input: { path: 'README.md' },
            },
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
              tool_use_id: 'call-v2-1',
              content: 'contents',
              is_error: undefined,
            },
          ],
        },
        parent_tool_use_id: null,
      },
      expect.objectContaining({ type: 'result', subtype: 'success', is_error: false }),
    ])

    await session.close()
  })

  it('step.ended(finish:stop) → onTurnEnd(completed)', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)

    const session = new OpenCodeRuntimeSession({
      sessionId: 513423,
      opencodeSessionId: 'ses_fake',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    // 验证 normalized result 含 subtype + is_error 的辅助
    const onOutput = vi.fn()

    const onTurnEnd = vi.fn()
    const lls = new LongLivedSession({
      sessionId: 513423,
      runtimeSession: session,
      events: { onOutput: (o) => onOutput(o), onTurnEnd: (info) => onTurnEnd(info) },
    })
    lls.start()

    // 等待 SSE pump 调用 events()
    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })

    // 起一个 turn
    await session.prompt({ text: 'hello' })
    expect(mockClient.v2.session.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ delivery: 'queue', resume: true }),
      { throwOnError: true },
    )

    // 注入 step.ended 事件（正常终步）
    stream.push({
      type: 'session.next.step.ended',
      data: {
        timestamp: Date.now(),
        sessionID: 'ses_fake',
        assistantMessageID: 'msg_1',
        finish: 'stop',
      },
    })

    // 等待 onTurnEnd 触发
    await vi.waitFor(() => expect(onTurnEnd).toHaveBeenCalled(), { timeout: 2000 })

    // 核心断言：成功 turn 必须触发 completed
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'completed' })

    // 额外断言：onOutput 收到的 normalized result 必须含 subtype + is_error
    const resultOutput = onOutput.mock.calls.find((call) =>
      call[0].normalized?.some((m: { type: string }) => m.type === 'result'),
    )?.[0] as RuntimeOutput | undefined
    expect(resultOutput).toBeDefined()
    const resultMsg = resultOutput!.normalized.find((m: { type: string }) => m.type === 'result') as
      | { type: string; subtype?: string; is_error?: boolean }
      | undefined
    expect(resultMsg).toBeDefined()
    expect(resultMsg!.subtype).toBe('success')
    expect(resultMsg!.is_error).toBe(false)

    // 清理
    await session.close()
  })

  it('旧实现路径确认：未转换的 RuntimeMessage → onTurnEnd(turn-error)', async () => {
    // 这条测试保证旧实现（RuntimeMessage 直接当 SDKMessage）会触发 turn-error。
    // 用于文档化 bug 行为 + 防止误修 LongLivedSession 检测规则。
    const onTurnEnd = vi.fn()
    const broken: RuntimeOutput = {
      raw: {},
      normalized: [{ type: 'result', status: 'success', text: 'Turn completed' } as never],
    }
    const mock = makeMockRuntimeSession([broken])
    const lls = new LongLivedSession({
      sessionId: 624537,
      runtimeSession: mock,
      events: { onTurnEnd: (info) => onTurnEnd(info) },
    })

    lls.start()
    await vi.waitFor(() => expect(onTurnEnd).toHaveBeenCalled(), { timeout: 1000 })

    expect(onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'turn-error' }))
  })
})

describe('OpenCode V2 prompt admission failures', () => {
  it('reports a rejected queue request as failed instead of started-turn', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    mockClient.v2.session.prompt.mockRejectedValueOnce(new Error('401 unauthorized'))
    const session = new OpenCodeRuntimeSession({
      sessionId: 235969,
      opencodeSessionId: 'ses-queue-rejected',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    await expect(session.prompt({ text: 'hello' })).resolves.toEqual({
      disposition: 'failed',
      reason: '401 unauthorized',
    })
  })

  it('reports a rejected steer request as failed instead of steered-turn', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    const session = new OpenCodeRuntimeSession({
      sessionId: 56068,
      opencodeSessionId: 'ses-steer-rejected',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })
    await expect(session.prompt({ text: 'first' })).resolves.toEqual({
      disposition: 'started-turn',
    })
    mockClient.v2.session.prompt.mockRejectedValueOnce(new Error('409 conflict'))

    await expect(session.prompt({ text: 'steer' })).resolves.toEqual({
      disposition: 'failed',
      reason: '409 conflict',
    })
  })
})

describe('OpenCode V2 interrupt lifecycle', () => {
  it('emits a turn terminal after the server accepts an interrupt', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    const session = new OpenCodeRuntimeSession({
      sessionId: 661789,
      opencodeSessionId: 'ses-interrupted',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })
    const messages = session.messages()

    await expect(session.prompt({ text: 'run a long tool' })).resolves.toEqual({
      disposition: 'started-turn',
    })
    const terminal = messages.next()
    await session.interrupt()

    await expect(terminal).resolves.toMatchObject({
      done: false,
      value: {
        rawContentType: 'durable_event',
        normalized: [
          expect.objectContaining({
            type: 'result',
            subtype: 'success',
            is_error: false,
            terminal_reason: 'aborted_streaming',
          }),
        ],
      },
    })
    await expect(session.prompt({ text: 'next turn' })).resolves.toEqual({
      disposition: 'started-turn',
    })
    expect(mockClient.v2.session.interrupt).toHaveBeenCalledWith(
      { sessionID: 'ses-interrupted' },
      { throwOnError: true },
    )

    await session.close()
  })

  it('exposes a rejected server interrupt without emitting a false terminal', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    mockClient.v2.session.interrupt.mockRejectedValueOnce(new Error('interrupt rejected'))
    const session = new OpenCodeRuntimeSession({
      sessionId: 752479,
      opencodeSessionId: 'ses-interrupt-rejected',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    await session.prompt({ text: 'run a long tool' })
    await expect(session.interrupt()).rejects.toThrow('interrupt rejected')
    await expect(session.prompt({ text: 'steer after rejection' })).resolves.toEqual({
      disposition: 'steered-turn',
    })

    await session.close()
  })
})

// ─── SSE parse 失败存储回归测试 ─────────────────────────────────

describe('SSE parse 失败 → 存储为 error 包装', () => {
  it('JSON 解析失败的 SSE data → pushOutput error 包装，不静默丢弃', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)

    const session = new OpenCodeRuntimeSession({
      sessionId: 710679,
      opencodeSessionId: 'ses_parse_fail',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    const onOutput = vi.fn()
    const lls = new LongLivedSession({
      sessionId: 710679,
      runtimeSession: session,
      events: { onOutput: (o) => onOutput(o), onTurnEnd: vi.fn() },
    })
    lls.start()

    // 等待 SSE pump 就绪
    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })

    // 注入 JSON 解析失败的 SSE 事件
    const malformedRaw = { type: 'session.next.unknown', data: 'not valid json{' }
    stream.push(malformedRaw)

    // 等待 onOutput 收到 error 包装
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalled(), { timeout: 1000 })

    const output = onOutput.mock.calls[0]?.[0] as RuntimeOutput | undefined
    expect(output).toBeDefined()
    expect(output!.rawContentType).toBe('error')
    expect(output!.raw).toEqual({ error: 'sse_parse_failed', raw: malformedRaw })
    expect(output!.normalized).toEqual([])

    await session.close()
  })

  it('非 object 类型的 raw → pushOutput error 包装', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)

    const session = new OpenCodeRuntimeSession({
      sessionId: 393303,
      opencodeSessionId: 'ses_parse_prim',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    const onOutput = vi.fn()
    const lls = new LongLivedSession({
      sessionId: 393303,
      runtimeSession: session,
      events: { onOutput: (o) => onOutput(o), onTurnEnd: vi.fn() },
    })
    lls.start()

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })

    // 注入非 object 的 raw（如 string）
    stream.push('just a string')

    await vi.waitFor(() => expect(onOutput).toHaveBeenCalled(), { timeout: 1000 })

    const output = onOutput.mock.calls[0]?.[0] as RuntimeOutput | undefined
    expect(output).toBeDefined()
    expect(output!.rawContentType).toBe('error')
    expect(output!.raw).toEqual({ error: 'sse_parse_failed', raw: 'just a string' })
    expect(output!.normalized).toEqual([])

    await session.close()
  })
})

// ─── abort 在途事件不丢回归测试 ─────────────────────────────────

describe('SSE pump abort → 在途事件不丢', () => {
  it('abort 后 SSE stream 中已缓冲的事件仍被处理后才退出', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)

    const session = new OpenCodeRuntimeSession({
      sessionId: 180839,
      opencodeSessionId: 'ses_abort',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    const onOutput = vi.fn()
    const lls = new LongLivedSession({
      sessionId: 180839,
      runtimeSession: session,
      events: { onOutput: (o) => onOutput(o), onTurnEnd: vi.fn() },
    })
    lls.start()

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })

    // 先 push 一个事件确保 pump 正常处理
    stream.push({
      type: 'session.next.text.ended',
      data: { text: 'before-abort' },
    })

    await vi.waitFor(() => expect(onOutput).toHaveBeenCalled(), { timeout: 1000 })
    onOutput.mockClear()

    // 直接触发 abort（模拟服务端断连前 SSE client 内部已缓冲了事件）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(session as any).sseAborter.abort()

    // push 已缓冲的事件 — pump 应处理完后再检查 abort → break
    stream.push({
      type: 'session.next.text.ended',
      data: { text: 'buffered-after-abort' },
    })

    // 等待事件被 pump 处理
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalled(), { timeout: 1000 })

    const output = onOutput.mock.calls[0]?.[0] as RuntimeOutput | undefined
    expect(output?.rawContentType).toBe('durable_event')
    expect((output?.raw as Record<string, unknown>)?.data).toMatchObject({
      text: 'buffered-after-abort',
    })

    // 清理：sseAborter 已被访问并 abort，doClose 中 sseAborter?.abort() 无副作用
    await session.close()
  })
})

describe('OpenCode V2 close barrier', () => {
  it('waits for the aborted SSE pump to settle before close returns', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream, false)
    let pumpSettled = false
    const serverInstance = {
      close: () => {
        setTimeout(() => {
          pumpSettled = true
          void stream.return()
        }, 10)
      },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 231232,
      opencodeSessionId: 'ses-close-barrier',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
      serverInstance,
    })

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })
    await session.close()

    expect(pumpSettled).toBe(true)
  })

  it('propagates a server cleanup failure through the public session close boundary', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    const session = new OpenCodeRuntimeSession({
      sessionId: 556942,
      opencodeSessionId: 'ses-close-error',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
      serverInstance: {
        close: () => {
          throw new Error('server close failed')
        },
      },
    })

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1000,
    })
    const waitingOutput = session.messages().next()
    await expect(session.close()).rejects.toThrow('server close failed')
    await expect(waitingOutput).resolves.toEqual({ value: undefined, done: true })
  })

  it('settles an SSE fatal close without waiting for its own pump and cleans server/config', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'opencode-sse-fatal-'))
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    mockClient.v2.session.events.mockRejectedValueOnce(new Error('SSE disconnected'))
    const serverInstance = { close: vi.fn() }
    const session = new OpenCodeRuntimeSession({
      sessionId: 503159,
      opencodeSessionId: 'ses-sse-fatal-close',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
      v2ConfigDir: configDir,
      serverInstance,
    })

    try {
      await vi.waitFor(() => expect(serverInstance.close).toHaveBeenCalled(), { timeout: 1_000 })
      await vi.waitFor(() => expect(existsSync(configDir)).toBe(false), { timeout: 200 })
      await expect(session.close()).resolves.toBeUndefined()
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('turns an unexpected serve exit into a durable error and strict cleanup', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'opencode-server-exit-'))
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    let notifyServerExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const unregisterExitListener = vi.fn()
    const serverInstance = {
      close: vi.fn(),
      onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void) {
        notifyServerExit = listener
        return unregisterExitListener
      },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 208718,
      opencodeSessionId: 'ses-server-exit',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
      v2ConfigDir: configDir,
      serverInstance,
    })
    const messages = session.messages()

    try {
      await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
        timeout: 1_000,
      })
      expect(notifyServerExit).toBeTypeOf('function')
      const nextOutput = messages.next()
      notifyServerExit!(null, 'SIGKILL')

      await expect(nextOutput).resolves.toMatchObject({
        value: { rawContentType: 'error', raw: { error: expect.stringContaining('SIGKILL') } },
        done: false,
      })
      await expect(messages.next()).rejects.toThrow('OpenCode server exited unexpectedly')
      await vi.waitFor(() => expect(existsSync(configDir)).toBe(false), { timeout: 200 })
      expect(serverInstance.close).toHaveBeenCalled()
      expect(unregisterExitListener).toHaveBeenCalled()
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('unsubscribes serve exit before normal close sends SIGTERM', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)
    let listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    const unregisterExitListener = vi.fn(() => {
      listener = undefined
    })
    const serverInstance = {
      close: vi.fn(() => listener?.(null, 'SIGTERM')),
      onExit(next: (code: number | null, signal: NodeJS.Signals | null) => void) {
        listener = next
        return unregisterExitListener
      },
    }
    const session = new OpenCodeRuntimeSession({
      sessionId: 20765,
      opencodeSessionId: 'ses-normal-server-close',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
      serverInstance,
    })

    await vi.waitFor(() => expect(mockClient.v2.session.events).toHaveBeenCalled(), {
      timeout: 1_000,
    })
    await expect(session.close()).resolves.toBeUndefined()
    expect(unregisterExitListener).toHaveBeenCalledOnce()
    expect(serverInstance.close).toHaveBeenCalledOnce()
  })
})

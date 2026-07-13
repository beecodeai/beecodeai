/**
 * OpenCodeRuntimeSession SSE pump 回归测试
 *
 * 用 fake V2 client 模拟 SSE 流，验证 step.ended 事件经
 * converter → toSDKMessage → pushOutput → LongLivedSession 完整链路后
 * 触发 onTurnEnd({ status: 'completed' })。
 *
 * 旧实现（缺少 toSDKMessage 转换）此测试必然失败，因为 normalized
 * 中的 result 消息缺 subtype/is_error 字段，LongLivedSession 会误报 turn-error。
 */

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

function makeMockClient(stream: MockSSEStream) {
  return {
    v2: {
      session: {
        events: vi.fn().mockResolvedValue({ stream }),
        prompt: vi.fn().mockResolvedValue(undefined),
        interrupt: vi.fn().mockResolvedValue(undefined),
      },
    },
  }
}

function makeMockRuntimeSession(outputs: RuntimeOutput[]): IRuntimeSession {
  return {
    sessionId: 'mock-sid',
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
  it('step.ended(finish:stop) → onTurnEnd(completed)', async () => {
    const stream = new MockSSEStream()
    const mockClient = makeMockClient(stream)

    const session = new OpenCodeRuntimeSession({
      sessionId: 'reg-test-sid',
      opencodeSessionId: 'ses_fake',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      client: mockClient as any,
    })

    // 验证 normalized result 含 subtype + is_error 的辅助
    const onOutput = vi.fn()

    const onTurnEnd = vi.fn()
    const lls = new LongLivedSession({
      sessionId: 'reg-test-sid',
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
    expect(mockClient.v2.session.prompt).toHaveBeenCalled()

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
      sessionId: 'test-broken',
      runtimeSession: mock,
      events: { onTurnEnd: (info) => onTurnEnd(info) },
    })

    lls.start()
    await vi.waitFor(() => expect(onTurnEnd).toHaveBeenCalled(), { timeout: 1000 })

    expect(onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'turn-error' }))
  })
})

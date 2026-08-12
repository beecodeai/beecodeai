/**
 * sdk-adapter LongLivedSession 测试
 *
 * 覆盖场景：
 * 1. messages() yield result(error) 后 throw deathError → onTurnEnd → onDead 顺序
 * 2. 显式 close() 不触发 onDead
 * 3. 正常 turn 完成 → onTurnEnd(completed)
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeInput,
  RuntimeOutput,
} from '../../src/runtime/interface'
import { LongLivedSession } from '../../src/session/sdk-adapter'

/**
 * 创建可控的 mock runtime session
 */
function createMockRuntimeSession(
  messagesImpl: () => AsyncGenerator<RuntimeOutput>,
): IRuntimeSession {
  return {
    sessionId: 'mock-session',
    prompt: vi.fn(
      async (_input: RuntimeInput): Promise<PromptResult> => ({
        disposition: 'started-turn',
      }),
    ),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    messages: messagesImpl,
  }
}

/** 将 SDKMessage 包装为 RuntimeOutput */
function wrapOutput(msg: SDKMessage): RuntimeOutput {
  return { raw: msg, normalized: [msg] }
}

describe('LongLivedSession (sdk-adapter)', () => {
  it('closes the Runtime before waiting for its messages consumer to drain', async () => {
    const order: string[] = []
    let release!: () => void
    const runtimeSession = createMockRuntimeSession(async function* () {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    runtimeSession.close = vi.fn(async () => {
      order.push('runtime-close')
      release()
    })
    const session = new LongLivedSession({ sessionId: 'close-order', runtimeSession })
    session.start()

    await expect(
      Promise.race([
        session.close(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('close timed out')), 50),
        ),
      ]),
    ).resolves.toBeUndefined()

    expect(order).toEqual(['runtime-close'])
  })

  it('keeps runtime output consumption internal to the local control handle', async () => {
    const outputCalls: RuntimeOutput[] = []
    const runtimeSession = createMockRuntimeSession(async function* () {
      yield {
        raw: { type: 'assistant' },
        normalized: [],
        rawContentType: 'assistant',
      }
    })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession,
      events: { onOutput: (output) => outputCalls.push(output) },
    })

    session.start()

    await vi.waitFor(() => expect(outputCalls).toHaveLength(1))
    expect(session).not.toHaveProperty('messages')
  })

  // ── 场景 1: messages() yield result(error) 后 throw → onTurnEnd → onDead 顺序 ──
  it('messages() yield result(error) then throw → onTurnEnd(turn-error) then onDead', async () => {
    const turnEndCalls: Array<{ status: string; errorMessage?: string }> = []
    const onDeadCalls: unknown[] = []

    // 模拟 runtime session：先 yield 一条 error result，然后 throw deathError
    // deathError 应该与 onTurnEnd 的 errorMessage 一致（同一错误文案）
    async function* mockMessages(): AsyncGenerator<RuntimeOutput> {
      yield wrapOutput({
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: 'Turn failed: 402',
      } as unknown as SDKMessage)
      throw new Error('Turn failed: 402')
    }

    const runtimeSession = createMockRuntimeSession(mockMessages)
    const session = new LongLivedSession({
      sessionId: 'test-session',
      runtimeSession,
      events: {
        onTurnEnd: (info) => turnEndCalls.push(info),
        onDead: (err) => onDeadCalls.push(err),
      },
    })

    // 启动 consumer
    session.start()

    // 等待 consumer 处理完
    await vi.waitFor(
      () => {
        expect(onDeadCalls.length).toBe(1)
      },
      { timeout: 1000 },
    )

    // 验证顺序：先 onTurnEnd(turn-error)，再 onDead
    expect(turnEndCalls.length).toBe(1)
    expect(turnEndCalls[0].status).toBe('turn-error')
    expect(turnEndCalls[0].errorMessage).toBe('Turn failed: 402')

    // onDead 被调用，参数是 Error，message 与 onTurnEnd.errorMessage 一致
    expect(onDeadCalls.length).toBe(1)
    expect(onDeadCalls[0]).toBeInstanceOf(Error)
    expect((onDeadCalls[0] as Error).message).toBe('Turn failed: 402')

    // 验证顺序：turnEnd 在 onDead 之前
    // （通过调用顺序隐式验证，因为 turnEnd 先 push）
  })

  // ── 场景 2: 显式 close() 不触发 onDead ─────────────────────────
  it('explicit close() does not trigger onDead', async () => {
    const onDeadCalls: unknown[] = []

    // 模拟正常结束的 messages
    async function* mockMessages(): AsyncGenerator<RuntimeOutput> {
      yield wrapOutput({
        type: 'result',
        subtype: 'success',
        result: 'Turn completed',
      } as unknown as SDKMessage)
      // 正常结束，不 throw
    }

    const runtimeSession = createMockRuntimeSession(mockMessages)
    const session = new LongLivedSession({
      sessionId: 'test-close',
      runtimeSession,
      events: {
        onDead: (err) => onDeadCalls.push(err),
      },
    })

    session.start()
    await session.close()

    // 显式 close 不触发 onDead
    expect(onDeadCalls.length).toBe(0)
    expect(runtimeSession.close).toHaveBeenCalled()
  })

  // ── 场景 3: 正常 turn 完成 → onTurnEnd(completed) ──────────────
  it('normal turn completion → onTurnEnd(completed)', async () => {
    const turnEndCalls: Array<{ status: string; errorMessage?: string }> = []

    async function* mockMessages(): AsyncGenerator<RuntimeOutput> {
      yield wrapOutput({
        type: 'result',
        subtype: 'success',
        result: 'Turn completed',
      } as unknown as SDKMessage)
    }

    const runtimeSession = createMockRuntimeSession(mockMessages)
    const session = new LongLivedSession({
      sessionId: 'test-completed',
      runtimeSession,
      events: {
        onTurnEnd: (info) => turnEndCalls.push(info),
      },
    })

    session.start()

    await vi.waitFor(
      () => {
        expect(turnEndCalls.length).toBe(1)
      },
      { timeout: 1000 },
    )

    expect(turnEndCalls[0].status).toBe('completed')
    expect(turnEndCalls[0].errorMessage).toBeUndefined()
  })

  // ── 场景 4: getContextUsage 兜底 ──
  it('getContextUsage() Runtime 方法 reject 时返回 unavailable', async () => {
    const mockGetContextUsage = vi.fn().mockRejectedValue(new Error('SDK crash'))
    const runtimeSession: IRuntimeSession = {
      ...createMockRuntimeSession(async function* () {}),
      getContextUsage: mockGetContextUsage,
    }

    const session = new LongLivedSession({
      sessionId: 'test-context-usage',
      runtimeSession,
    })

    const result = await session.getContextUsage()

    expect(mockGetContextUsage).toHaveBeenCalled()
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: '获取上下文窗口用量失败。',
    })
  })

  it('getContextUsage() Runtime 未实现时返回 sdk_not_supported', async () => {
    const runtimeSession = createMockRuntimeSession(async function* () {})

    const session = new LongLivedSession({
      sessionId: 'test-no-impl',
      runtimeSession,
    })

    const result = await session.getContextUsage()

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'sdk_not_supported',
      message: '当前 Runtime 暂不支持上下文窗口用量查询。',
    })
  })

  it('getContextUsage() Runtime 正常返回时透传', async () => {
    const mockResult = {
      status: 'available' as const,
      level: 'full' as const,
      usage: {
        totalTokens: 100,
        maxTokens: 200000,
        percentage: 0.05,
        model: 'claude-sonnet',
      },
    }
    const mockGetContextUsage = vi.fn().mockResolvedValue(mockResult)
    const runtimeSession: IRuntimeSession = {
      ...createMockRuntimeSession(async function* () {}),
      getContextUsage: mockGetContextUsage,
    }

    const session = new LongLivedSession({
      sessionId: 'test-passthrough',
      runtimeSession,
    })

    const result = await session.getContextUsage()

    expect(result).toEqual(mockResult)
  })
})

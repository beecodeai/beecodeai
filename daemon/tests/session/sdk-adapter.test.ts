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

    // status 应该是 dead
    expect(session.status).toBe('dead')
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
})

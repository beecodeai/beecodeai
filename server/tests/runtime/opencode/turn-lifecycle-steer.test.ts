/**
 * Turn 生命周期 + Steer 路由集成测试
 *
 * 验证本 PR 修复的核心场景：中间步 step.ended(finish='tool-calls') 不翻 idle，
 * 第二条 prompt 走 steer 而不是 launchTurn。
 *
 * 不依赖 opencode server 或 SDK——直接测试 TurnOrientedSession 状态机 +
 * converter-v2 的 turnEnded 判定。
 */

import { describe, expect, it, vi } from 'vitest'
import type {
  IRuntimeSession,
  PromptResult,
  RuntimeInput,
  RuntimeOutput,
} from '../../../src/runtime/interface'
import { convertV2Event } from '../../../src/runtime/opencode/converter-v2'
import { TurnOrientedSession } from '../../../src/runtime/shared/turn-oriented-session'
import type { RuntimeMessage } from '../../../src/runtime/types'
import { toSDKMessage } from '../../../src/runtime/types'
import { LongLivedSession } from '../../../src/session/sdk-adapter'

// ─── 测试用 session 子类 ─────────────────────────────────────

class TestSession extends TurnOrientedSession {
  readonly sessionId = 'test-sid'
  launchTurnCalls: string[] = []
  steerCalls: string[] = []
  doInterruptCalls = 0
  doCloseCalls = 0
  outputs: RuntimeOutput[] = []

  // 暴露 status 供测试断言
  get currentStatus() {
    return (this as unknown as { status: string }).status
  }

  protected async launchTurn(text: string): Promise<void> {
    this.launchTurnCalls.push(text)
  }

  protected async steer(text: string): Promise<boolean> {
    this.steerCalls.push(text)
    return true
  }

  protected async doInterrupt(): Promise<void> {
    this.doInterruptCalls++
  }

  protected async doClose(): Promise<void> {
    this.doCloseCalls++
  }

  // 模拟 SSE pump: 接收 converter 结果并更新状态
  feedEvent(finish?: string): ReturnType<typeof convertV2Event> {
    const event = {
      type: 'session.next.step.ended' as const,
      data: {
        timestamp: Date.now(),
        sessionID: 'ses_test',
        assistantMessageID: 'msg_1',
        cost: 0,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        ...(finish !== undefined ? { finish } : {}),
      },
    }
    const result = convertV2Event(event)
    if (result.turnEnded) {
      this.markTurnEnded()
    }
    if (result.messages.length > 0) {
      const sdkMessages = result.messages.map((m) => toSDKMessage(m))
      this.pushOutput({ raw: event, normalized: sdkMessages })
    }
    return result
  }

  // 模拟 step.failed
  feedFailed(errorMsg?: string): ReturnType<typeof convertV2Event> {
    const data: Record<string, unknown> = {
      timestamp: Date.now(),
      sessionID: 'ses_test',
      assistantMessageID: 'msg_1',
      cost: 0,
      tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    if (errorMsg) data.error = { message: errorMsg }
    const result = convertV2Event({ type: 'session.next.step.failed', data })
    if (result.turnEnded) {
      this.markTurnEnded()
    }
    if (result.messages.length > 0) {
      const sdkMessages = result.messages.map((m) => toSDKMessage(m))
      this.pushOutput({
        raw: { type: 'session.next.step.failed', data },
        normalized: sdkMessages,
      })
    }
    return result
  }
}

// ─── 核心场景：多步 turn 不提前 idle ─────────────────────────

describe('Turn 生命周期 + Steer 路由', () => {
  it('tool-calls 中间步 → status 保持 turn-running', () => {
    const s = new TestSession()

    // 模拟 turn 开始
    s.prompt({ text: 'do something', isResume: false } as RuntimeInput)
    expect(s.currentStatus).toBe('turn-running')
    expect(s.launchTurnCalls).toHaveLength(1)

    // 中间步：tool-calls → 不结束
    const r = s.feedEvent('tool-calls')
    expect(r.turnEnded).toBe(false)
    expect(s.currentStatus).toBe('turn-running') // 仍 running
  })

  it('tool-calls 步后 prompt → 走 steer（非 launchTurn）', async () => {
    const s = new TestSession()

    // turn 开始
    await s.prompt({ text: 'task 1', isResume: false } as RuntimeInput)
    expect(s.launchTurnCalls).toHaveLength(1)
    expect(s.steerCalls).toHaveLength(0)

    // 模拟中间步（tool-calls 完成）
    s.feedEvent('tool-calls')
    expect(s.currentStatus).toBe('turn-running')

    // 中途发第二条 prompt → 应走 steer
    const result = await s.prompt({ text: 'change plan', isResume: false } as RuntimeInput)
    expect(result.disposition).toBe('steered-turn')
    expect(s.steerCalls).toHaveLength(1)
    expect(s.steerCalls[0]).toBe('change plan')
    expect(s.launchTurnCalls).toHaveLength(1) // 没新增 launchTurn
  })

  it('终步 stop → status 翻 idle，下一条 prompt 走 launchTurn', async () => {
    const s = new TestSession()

    // turn 开始
    await s.prompt({ text: 'task 1', isResume: false } as RuntimeInput)
    expect(s.currentStatus).toBe('turn-running')

    // 终步
    const r = s.feedEvent('stop')
    expect(r.turnEnded).toBe(true)
    expect(s.currentStatus).toBe('idle')

    // 下一条 prompt → 新 turn
    const result = await s.prompt({ text: 'task 2', isResume: false } as RuntimeInput)
    expect(result.disposition).toBe('started-turn')
    expect(s.launchTurnCalls).toHaveLength(2)
    expect(s.steerCalls).toHaveLength(0)
  })

  it('step.failed → status 翻 idle（不 dead），下一条 prompt 可继续', async () => {
    const s = new TestSession()

    await s.prompt({ text: 'task 1', isResume: false } as RuntimeInput)
    expect(s.currentStatus).toBe('turn-running')

    // step.failed
    const r = s.feedFailed('API error')
    expect(r.turnEnded).toBe(true)
    expect(r.sessionDead).toBe(false)
    expect(s.currentStatus).toBe('idle')

    // 继续发送 prompt → 新 turn（不是 dead）
    const result = await s.prompt({ text: 'retry', isResume: false } as RuntimeInput)
    expect(result.disposition).toBe('started-turn')
    expect(s.launchTurnCalls).toHaveLength(2)
  })

  it('完整多步序列：tool-calls → tool-calls → stop', async () => {
    const s = new TestSession()

    // turn 开始
    await s.prompt({ text: 'complex task', isResume: false } as RuntimeInput)
    expect(s.currentStatus).toBe('turn-running')

    // Step 1: tool-calls（中间步）
    s.feedEvent('tool-calls')
    expect(s.currentStatus).toBe('turn-running')

    // Step 2: 又是 tool-calls（中间步）
    s.feedEvent('tool-calls')
    expect(s.currentStatus).toBe('turn-running')

    // 中途 steer
    const steerResult = await s.prompt({ text: 'change approach', isResume: false } as RuntimeInput)
    expect(steerResult.disposition).toBe('steered-turn')

    // Step 3: 终步 stop
    s.feedEvent('stop')
    expect(s.currentStatus).toBe('idle')

    // 确认只 launch 了一次
    expect(s.launchTurnCalls).toHaveLength(1)
    expect(s.steerCalls).toHaveLength(1)
  })

  it('终端去重：连续两个 terminal 只 markTurnEnded 一次', () => {
    const s = new TestSession()

    s.prompt({ text: 'task', isResume: false } as RuntimeInput)

    // 第一个 terminal
    s.feedEvent('stop')
    expect(s.currentStatus).toBe('idle')

    // 第二个 terminal（重复，模拟 finish 缺失兜底或 server 多-stop）
    s.feedEvent('stop')
    expect(s.currentStatus).toBe('idle') // 仍在 idle，未异常
  })

  it('turn 未开始时 prompt → launchTurn', async () => {
    const s = new TestSession()
    expect(s.currentStatus).toBe('idle')

    const result = await s.prompt({ text: 'first task', isResume: false } as RuntimeInput)
    expect(result.disposition).toBe('started-turn')
    expect(s.launchTurnCalls).toHaveLength(1)
  })

  it('closing 状态 → prompt 返回 dropped', async () => {
    const s = new TestSession()
    await s.close()
    const result = await s.prompt({ text: 'too late', isResume: false } as RuntimeInput)
    expect(result.disposition).toBe('dropped')
  })
})

// ─── LongLivedSession result 消息契约（OpenCode V2 回归）──────────
//
// 验证 OpenCode V2 converter 产出的 RuntimeMessage 经 toSDKMessage 转换后，
// LongLivedSession 能正确识别 subtype/is_error 并触发正确的 onTurnEnd 状态。

function makeMockSession(outputs: RuntimeOutput[]): IRuntimeSession {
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

describe('LongLivedSession result 消息契约', () => {
  it('toSDKMessage 转换后 → onTurnEnd(completed)', async () => {
    const onTurnEnd = vi.fn()
    const rm: RuntimeMessage = { type: 'result', status: 'success', text: 'Turn completed' }
    const sdkMsg = toSDKMessage(rm)

    const mock = makeMockSession([{ raw: {}, normalized: [sdkMsg] }])
    const lls = new LongLivedSession({
      sessionId: 'test',
      runtimeSession: mock,
      events: { onTurnEnd: (info) => onTurnEnd(info) },
    })

    lls.start()
    await vi.waitFor(() => expect(onTurnEnd).toHaveBeenCalled(), { timeout: 1000 })

    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'completed' })
  })

  it('RuntimeMessage.result(status:success) → subtype:success + is_error:false', () => {
    const rm: RuntimeMessage = { type: 'result', status: 'success', text: 'Turn completed' }
    const sdk = toSDKMessage(rm) as { type: string; subtype?: string; is_error?: boolean }
    expect(sdk.type).toBe('result')
    expect(sdk.subtype).toBe('success')
    expect(sdk.is_error).toBe(false)
  })

  it('RuntimeMessage.result(status:error) → subtype:error_during_execution + is_error:true', () => {
    const rm: RuntimeMessage = { type: 'result', status: 'error', text: 'API failed' }
    const sdk = toSDKMessage(rm) as { type: string; subtype?: string; is_error?: boolean }
    expect(sdk.type).toBe('result')
    expect(sdk.subtype).toBe('error_during_execution')
    expect(sdk.is_error).toBe(true)
  })

  it('未转换的 RuntimeMessage（旧实现）→ onTurnEnd(turn-error)', async () => {
    const onTurnEnd = vi.fn()
    // 模拟旧 OpenCode V2 行为：直接把 RuntimeMessage 当 SDKMessage 塞进 normalized
    const brokenOutput: RuntimeOutput = {
      raw: {},
      normalized: [{ type: 'result', status: 'success', text: 'Turn completed' } as never],
    }

    const mock = makeMockSession([brokenOutput])
    const lls = new LongLivedSession({
      sessionId: 'test',
      runtimeSession: mock,
      events: { onTurnEnd: (info) => onTurnEnd(info) },
    })

    lls.start()
    await vi.waitFor(() => expect(onTurnEnd).toHaveBeenCalled(), { timeout: 1000 })

    expect(onTurnEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'turn-error' }))
  })
})

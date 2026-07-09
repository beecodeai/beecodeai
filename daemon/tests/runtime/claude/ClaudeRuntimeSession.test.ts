/**
 * ClaudeRuntimeSession 单元测试
 *
 * Phase 0 TDD: 验证 interrupt/_status 和 messages 流等价行为。
 * 先写失败测试（红），再实现最小修复（绿）。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeRuntimeSession } from '../../../src/runtime/claude/ClaudeRuntimeSession'

// ─── mock SDK query ────────────────────────────────────────────────────

/** 共享 interrupt mock（每个测试重置） */
const mockInterrupt = vi.fn<[], Promise<void>>().mockResolvedValue(undefined)
const mockGetContextUsage = vi.fn()

/** 共享消息数组 — 测试通过 push 控制 query 产出 */
let mockMessages: SDKMessage[] = []

// 导入的是 query as sdkQuery，需要 mock 整个模块
vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  return {
    query: vi.fn(() => {
      const msgs = [...mockMessages] // 快照当前消息
      // 创建真正的 AsyncGenerator 再 Object.assign 扩展方法
      // 这样 for await 能直接消费（AsyncGenerator 自身即 AsyncIterable）
      const gen = (async function* () {
        for (const msg of msgs) {
          yield msg
        }
      })()
      return Object.assign(gen, {
        interrupt: mockInterrupt,
        getContextUsage: mockGetContextUsage,
      })
    }),
  }
})

// ─── helpers ───────────────────────────────────────────────────────────

function makeAssistantMsg(text: string): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  } as SDKMessage
}

function makeResultMsg(subtype: 'success' | 'error' = 'success'): SDKMessage {
  return {
    type: 'result',
    subtype,
  } as SDKMessage
}

function makeSession(): ClaudeRuntimeSession {
  return new ClaudeRuntimeSession({
    sessionId: 'test-session',
    options: {} as never,
    input: (async function* () {
      yield { type: 'user', message: { role: 'user', content: 'hello' } } as SDKMessage
    })(),
  })
}

// ─── tests ─────────────────────────────────────────────────────────────

describe('ClaudeRuntimeSession', () => {
  afterEach(() => {
    mockMessages = []
    mockInterrupt.mockReset().mockResolvedValue(undefined)
    mockGetContextUsage.mockReset()
  })

  // ── status 初始值 ──────────────────────────────────────────────────

  it('初始 status 为 idle', () => {
    const session = makeSession()
    expect(session.status).toBe('idle')
  })

  // ── messages() _status 管理 ────────────────────────────────────────

  it('messages() 流过消息时 _status 应变为 turn-running', async () => {
    mockMessages = [makeAssistantMsg('hello')]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(session.status).toBe('turn-running')
  })

  it('messages() 收到 result 后 _status 应恢复 idle', async () => {
    mockMessages = [makeAssistantMsg('hello'), makeResultMsg('success')]
    const session = makeSession()

    const gen = session.messages()
    await gen.next() // assistant
    expect(session.status).toBe('turn-running')
    await gen.next() // result
    expect(session.status).toBe('idle')
  })

  it('messages() 多 turn 应正确流转 status', async () => {
    mockMessages = [
      makeAssistantMsg('t1'),
      makeResultMsg('success'),
      makeAssistantMsg('t2'),
      makeResultMsg('success'),
    ]
    const session = makeSession()

    const gen = session.messages()
    await gen.next() // t1 assistant → turn-running
    expect(session.status).toBe('turn-running')
    await gen.next() // t1 result → idle
    expect(session.status).toBe('idle')
    await gen.next() // t2 assistant → turn-running
    expect(session.status).toBe('turn-running')
    await gen.next() // t2 result → idle
    expect(session.status).toBe('idle')
  })

  // ── interrupt ──────────────────────────────────────────────────────

  it('interrupt() 在 idle 状态不应调 query.interrupt()', async () => {
    const session = makeSession()
    await session.interrupt()
    expect(mockInterrupt).not.toHaveBeenCalled()
  })

  it('interrupt() 在 turn-running 状态应调 query.interrupt()', async () => {
    // 用一个无限等待的消息，让 query 不会自然结束
    mockMessages = [makeAssistantMsg('processing')]
    const session = makeSession()

    const gen = session.messages()
    await gen.next() // 触发 turn-running
    expect(session.status).toBe('turn-running')

    await session.interrupt()
    expect(mockInterrupt).toHaveBeenCalledOnce()
  })

  // ── getContextUsage ────────────────────────────────────────────────

  it('getContextUsage() 代理到 SDK query.getContextUsage()', async () => {
    const session = makeSession()
    mockGetContextUsage.mockResolvedValue({
      totalTokens: 42,
      maxTokens: 100,
      percentage: 42,
      rawMaxTokens: 100,
      categories: [{ name: 'System prompt', tokens: 42, color: 'promptBorder' }],
      gridRows: [],
      model: 'claude-sonnet-4-20250514',
    })

    const result = await session.getContextUsage()
    expect(mockGetContextUsage).toHaveBeenCalledOnce()
    expect(result).toEqual({
      status: 'available',
      level: 'full',
      usage: {
        totalTokens: 42,
        maxTokens: 100,
        percentage: 42,
        rawMaxTokens: 100,
        categories: [{ name: 'System prompt', tokens: 42, color: 'promptBorder' }],
        gridRows: [],
        model: 'claude-sonnet-4-20250514',
      },
    })
  })

  // ── markTurnStart ──────────────────────────────────────────────────

  it('markTurnStart() 在 idle 状态应设为 turn-running', () => {
    const session = makeSession()
    session.markTurnStart()
    expect(session.status).toBe('turn-running')
  })

  it('markTurnStart() 在 dead 状态不应变更', () => {
    const session = makeSession()
    // 用反射设置 _status 为 dead（内部状态）
    ;(session as unknown as { _status: string })._status = 'dead'
    session.markTurnStart()
    expect(session.status).toBe('dead')
  })
})

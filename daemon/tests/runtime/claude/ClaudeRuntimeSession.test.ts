/**
 * ClaudeRuntimeSession 单元测试
 *
 * Phase 0 TDD: 验证 interrupt/_status 和 messages 流等价行为。
 * 先写失败测试（红），再实现最小修复（绿）。
 */

import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeRuntimeSession } from '../../../src/runtime/claude/ClaudeRuntimeSession'
import { InputInbox } from '../../../src/runtime/shared/input-inbox'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

// ─── mock SDK query ────────────────────────────────────────────────────

/** 共享 interrupt mock（每个测试重置） */
const mockInterrupt = vi.fn<[], Promise<void>>().mockResolvedValue(undefined)
const mockGetContextUsage = vi.fn()
const mockQueryReturn = vi.fn().mockResolvedValue({ done: true, value: undefined })

/** 共享消息数组 — 测试通过 push 控制 query 产出 */
let mockMessages: SDKMessage[] = []
let mockStreamError: Error | undefined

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

function makeAssistantSnapshot(id: string, text: string): SDKMessage {
  return {
    type: 'assistant',
    message: {
      id,
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  } as SDKMessage
}

function makeThinkingMsg(thinking: string): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'thinking', thinking, signature: 'sig-test' }],
    },
  } as SDKMessage
}

function makeMixedMsg(blocks: Array<{ type: string; [key: string]: unknown }>): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: blocks,
    },
  } as SDKMessage
}

function makeResultMsg(subtype: 'success' | 'error' = 'success'): SDKMessage {
  return {
    type: 'result',
    subtype,
  } as SDKMessage
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSession(engineContextWindow?: number): ClaudeRuntimeSession {
  const msgs = [...mockMessages]
  const query = Object.assign(
    (async function* () {
      for (const msg of msgs) yield msg
      if (mockStreamError) throw mockStreamError
    })(),
    {
      interrupt: mockInterrupt,
      getContextUsage: mockGetContextUsage,
      return: mockQueryReturn,
    },
  ) as unknown as Query
  return new ClaudeRuntimeSession({
    sessionId: 129746,
    runtimeSessionId: 'test-session',
    engineContextWindow,
    query,
    inbox: new InputInbox<SDKUserMessage>(),
  })
}

// ─── tests ─────────────────────────────────────────────────────────────

describe('ClaudeRuntimeSession', () => {
  afterEach(() => {
    mockMessages = []
    mockInterrupt.mockReset().mockResolvedValue(undefined)
    mockGetContextUsage.mockReset()
    mockQueryReturn.mockReset().mockResolvedValue({ done: true, value: undefined })
    mockStreamError = undefined
  })

  // ── status 初始值 ──────────────────────────────────────────────────

  it('初始 status 为 idle', () => {
    const session = makeSession()
    expect(session.status).toBe('idle')
  })

  // ── messages() _status 管理 ────────────────────────────────────────

  it('SDK output without an accepted prompt must not infer a running turn', async () => {
    mockMessages = [makeAssistantMsg('hello')]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(session.status).toBe('idle')
  })

  it('messages() 收到 result 后 _status 应恢复 idle', async () => {
    mockMessages = [makeAssistantMsg('hello'), makeResultMsg('success')]
    const session = makeSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn' })

    const gen = session.messages()
    await nextBusinessOutput(gen) // assistant
    expect(session.status).toBe('turn-running')
    await nextBusinessOutput(gen) // result
    expect(session.status).toBe('idle')
  })

  it('unknown SDK metadata after result must not reopen the turn', async () => {
    mockMessages = [
      makeResultMsg('success'),
      { type: 'system', subtype: 'future_post_turn_metadata' } as SDKMessage,
    ]
    const session = makeSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn' })
    const gen = session.messages()

    await nextBusinessOutput(gen)
    await nextBusinessOutput(gen)
    expect(session.status).toBe('idle')
    await session.close()

    expect(session.status).toBe('closing')
    expect(mockQueryReturn).toHaveBeenCalledOnce()
  })

  it('messages() 多 turn 应正确流转 status', async () => {
    mockMessages = [
      makeAssistantMsg('t1'),
      makeResultMsg('success'),
      makeAssistantMsg('t2'),
      makeResultMsg('success'),
    ]
    const session = makeSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn 1' })

    const gen = session.messages()
    await nextBusinessOutput(gen) // t1 assistant → turn-running
    expect(session.status).toBe('turn-running')
    await nextBusinessOutput(gen) // t1 result → idle
    expect(session.status).toBe('idle')
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn 2' })
    await nextBusinessOutput(gen) // t2 assistant → turn-running
    expect(session.status).toBe('turn-running')
    await nextBusinessOutput(gen) // t2 result → idle
    expect(session.status).toBe('idle')
  })

  it('queues an active-turn prompt as the next SDK input', async () => {
    const inbox = new InputInbox<SDKUserMessage>()
    const query = Object.assign(
      (async function* () {
        await new Promise(() => {})
      })(),
      {
        interrupt: mockInterrupt,
        getContextUsage: mockGetContextUsage,
        return: mockQueryReturn,
      },
    ) as unknown as Query
    const session = new ClaudeRuntimeSession({
      sessionId: 129746,
      runtimeSessionId: 'test-session',
      query,
      inbox,
    })
    const inputs = inbox[Symbol.asyncIterator]()

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'first prompt' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    const firstInput = await inputs.next()
    expect(firstInput.value).toMatchObject({ message: { content: 'first prompt' } })
    expect(firstInput.value).not.toHaveProperty('priority')

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'steer prompt' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    const steerInput = await inputs.next()
    expect(steerInput).toMatchObject({
      value: {
        message: { content: 'steer prompt' },
        priority: 'next',
      },
    })
    expect(steerInput.value).not.toHaveProperty('shouldQuery')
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
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn' })

    const gen = session.messages()
    await gen.next() // 触发 turn-running
    expect(session.status).toBe('turn-running')

    await session.interrupt()
    expect(mockInterrupt).toHaveBeenCalledOnce()
  })

  it('lazily recreates the Claude Query on the first prompt after an explicit interrupt', async () => {
    const firstExit = deferred<void>()
    const firstInterrupt = vi.fn(async () => {
      firstExit.reject(new Error('Claude Code returned an error result: interrupted by user'))
    })
    const firstQuery = Object.assign(
      (async function* () {
        yield makeAssistantMsg('running command')
        await firstExit.promise
      })(),
      {
        interrupt: firstInterrupt,
        getContextUsage: mockGetContextUsage,
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      },
    ) as unknown as Query

    const resumedInbox = new InputInbox<SDKUserMessage>()
    const resumedMessages = deferred<void>()
    const resumedQuery = Object.assign(
      (async function* () {
        await resumedMessages.promise
        yield makeAssistantMsg('second turn')
        yield makeResultMsg('success')
      })(),
      {
        interrupt: vi.fn(),
        getContextUsage: mockGetContextUsage,
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      },
    ) as unknown as Query
    const recreateQuery = vi.fn().mockResolvedValue({
      query: resumedQuery,
      inbox: resumedInbox,
    })
    const session = new ClaudeRuntimeSession({
      sessionId: 129746,
      runtimeSessionId: 'test-session',
      query: firstQuery,
      inbox: new InputInbox<SDKUserMessage>(),
      recreateQuery,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'run sleep 120' })
    const outputs = session.messages()
    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: { raw: { type: 'assistant' } },
    })

    await session.interrupt()
    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: {
        raw: { type: 'interrupted' },
        normalized: [{ type: 'result', subtype: 'success' }],
      },
    })
    expect(recreateQuery).not.toHaveBeenCalled()
    expect(session.status).toBe('idle')

    await expect(
      session.prompt({ inputId: crypto.randomUUID(), text: 'answer SECOND_TURN_OK' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(recreateQuery).toHaveBeenCalledOnce()
    const resumedInput = await resumedInbox[Symbol.asyncIterator]().next()
    expect(resumedInput.value).toMatchObject({
      type: 'user',
      message: { content: 'answer SECOND_TURN_OK' },
    })
    resumedMessages.resolve()
    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: { raw: { type: 'assistant' } },
    })
    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: { raw: { type: 'result', subtype: 'success' } },
    })
    expect(session.status).toBe('idle')
  })

  it('keeps the Query absent after an interrupt error result while the old stream stays open', async () => {
    const keepOpen = deferred<void>()
    const firstQuery = Object.assign(
      (async function* () {
        yield makeAssistantMsg('running command')
        yield makeResultMsg('error')
        await keepOpen.promise
      })(),
      {
        interrupt: vi.fn().mockResolvedValue(undefined),
        getContextUsage: mockGetContextUsage,
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      },
    ) as unknown as Query
    const replacement = makeSession()
    const recreateQuery = vi.fn().mockResolvedValue({
      query: (replacement as unknown as { query: Query }).query,
      inbox: new InputInbox<SDKUserMessage>(),
    })
    const session = new ClaudeRuntimeSession({
      sessionId: 129746,
      runtimeSessionId: 'test-session',
      query: firstQuery,
      inbox: new InputInbox<SDKUserMessage>(),
      recreateQuery,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'run sleep 120' })
    const outputs = session.messages()
    await nextBusinessOutput(outputs)
    await session.interrupt()

    await expect(nextBusinessOutput(outputs)).resolves.toMatchObject({
      value: {
        raw: { type: 'result', subtype: 'error' },
        normalized: [{ type: 'result', subtype: 'success' }],
      },
    })
    expect(recreateQuery).not.toHaveBeenCalled()
    expect(session.status).toBe('idle')
  }, 1_000)

  it('does not hide an unrelated Claude stream failure after interrupt was requested', async () => {
    const firstExit = deferred<void>()
    const streamError = new Error('transport connection reset')
    const firstQuery = Object.assign(
      (async function* () {
        yield makeAssistantMsg('running command')
        await firstExit.promise
      })(),
      {
        interrupt: vi.fn(async () => firstExit.reject(streamError)),
        getContextUsage: mockGetContextUsage,
        return: vi.fn().mockResolvedValue({ done: true, value: undefined }),
      },
    ) as unknown as Query
    const recreateQuery = vi.fn()
    const session = new ClaudeRuntimeSession({
      sessionId: 129746,
      runtimeSessionId: 'test-session',
      query: firstQuery,
      inbox: new InputInbox<SDKUserMessage>(),
      recreateQuery,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'run sleep 120' })
    const outputs = session.messages()
    await nextBusinessOutput(outputs)
    await session.interrupt()

    await expect(nextBusinessOutput(outputs)).rejects.toBe(streamError)
    expect(recreateQuery).not.toHaveBeenCalled()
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
        source: 'claude.sdk.getContextUsage',
      },
    })
  })

  it('getContextUsage() 用引擎认可的 1M 窗口重算百分比，而不是引擎的压缩窗口', async () => {
    const session = makeSession(1_000_000)
    mockGetContextUsage.mockResolvedValue({
      totalTokens: 150_000,
      maxTokens: 633_000,
      percentage: 23.7,
      rawMaxTokens: 633_000,
      categories: [],
      gridRows: [],
      model: 'glm-5.3-flash[1m]',
    })

    const result = await session.getContextUsage()

    expect(result).toMatchObject({
      status: 'available',
      level: 'full',
      usage: {
        totalTokens: 150_000,
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 15,
        model: 'glm-5.3-flash',
        source: 'claude.sdk.getContextUsage',
      },
    })
  })

  it('getContextUsage() SDK reject 时返回 unavailable', async () => {
    const session = makeSession()
    mockGetContextUsage.mockRejectedValue(new Error('CLI connection lost'))

    const result = await session.getContextUsage()

    expect(mockGetContextUsage).toHaveBeenCalledOnce()
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: 'Claude Code SDK getContextUsage() 调用失败。',
    })
  })

  it('messages() drains the SDK stream before releasing the persistent Query', async () => {
    mockMessages = [makeAssistantMsg('final'), makeResultMsg('success')]
    const session = makeSession()

    const outputs = []
    for await (const output of session.messages()) {
      if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
        outputs.push(output)
    }

    expect(outputs).toHaveLength(2)
    expect(mockQueryReturn).toHaveBeenCalledOnce()
  })

  it('commits only the final normalized snapshot for a repeated assistant message id', async () => {
    mockMessages = [
      makeAssistantSnapshot('assistant-1', ''),
      makeAssistantSnapshot('assistant-1', 'final answer'),
      makeResultMsg('success'),
    ]
    const session = makeSession()

    const outputs = []
    for await (const output of session.messages()) {
      if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
        outputs.push(output)
    }

    expect(outputs).toEqual([
      {
        raw: makeAssistantSnapshot('assistant-1', ''),
        normalized: [],
        rawContentType: 'delta_chunk',
      },
      {
        raw: makeAssistantSnapshot('assistant-1', 'final answer'),
        normalized: [makeAssistantSnapshot('assistant-1', 'final answer')],
        rawContentType: 'sdk_message',
      },
      {
        raw: makeResultMsg('success'),
        normalized: [makeResultMsg('success')],
        rawContentType: 'sdk_message',
      },
    ])
  })

  it('combines separate thinking, text, and tool blocks that reuse one assistant message id', async () => {
    const thinking = {
      type: 'assistant',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'thinking', thinking: '先分析问题', signature: 'sig-1' }],
      },
    } as SDKMessage
    const text = {
      type: 'assistant',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'text', text: '开始执行' }],
      },
    } as SDKMessage
    const tool = {
      type: 'assistant',
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'true' } }],
      },
    } as SDKMessage
    mockMessages = [thinking, text, tool, makeResultMsg('success')]
    const session = makeSession()

    const outputs = []
    for await (const output of session.messages()) {
      if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
        outputs.push(output)
    }

    expect(outputs).toEqual([
      { raw: thinking, normalized: [], rawContentType: 'delta_chunk' },
      { raw: text, normalized: [], rawContentType: 'delta_chunk' },
      {
        raw: tool,
        normalized: [
          expect.objectContaining({
            type: 'assistant',
            message: expect.objectContaining({
              id: 'assistant-1',
              content: [
                { type: 'thinking', thinking: '先分析问题', signature: 'sig-1' },
                { type: 'text', text: '开始执行' },
                { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'true' } },
              ],
            }),
          }),
        ],
        rawContentType: 'sdk_message',
      },
      {
        raw: makeResultMsg('success'),
        normalized: [makeResultMsg('success')],
        rawContentType: 'sdk_message',
      },
    ])
  })

  it('keeps repeated assistant snapshots pending across SDK status metadata', async () => {
    mockMessages = [
      makeAssistantSnapshot('assistant-1', 'partial'),
      { type: 'system', subtype: 'status', status: 'requesting' } as SDKMessage,
      makeAssistantSnapshot('assistant-1', 'final answer'),
      makeResultMsg('success'),
    ]
    const session = makeSession()

    const outputs = []
    for await (const output of session.messages()) {
      if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
        outputs.push(output)
    }
    const normalizedAssistant = outputs
      .flatMap((output) => output.normalized)
      .filter((message) => message.type === 'assistant')

    expect(normalizedAssistant).toEqual([makeAssistantSnapshot('assistant-1', 'final answer')])
  })

  it('flushes the final assistant snapshot before surfacing a stream failure', async () => {
    const streamError = new Error('stream failed after assistant snapshot')
    mockMessages = [
      makeAssistantSnapshot('assistant-1', ''),
      makeAssistantSnapshot('assistant-1', 'final before failure'),
    ]
    mockStreamError = streamError
    const session = makeSession()
    const outputs = []

    await expect(
      (async () => {
        for await (const output of session.messages()) {
          if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
            outputs.push(output)
        }
      })(),
    ).rejects.toBe(streamError)

    expect(outputs).toEqual([
      {
        raw: makeAssistantSnapshot('assistant-1', ''),
        normalized: [],
        rawContentType: 'delta_chunk',
      },
      {
        raw: makeAssistantSnapshot('assistant-1', 'final before failure'),
        normalized: [makeAssistantSnapshot('assistant-1', 'final before failure')],
        rawContentType: 'sdk_message',
      },
    ])
  })

  it('close() releases an idle Query instead of waiting for the CLI to exit on stdin EOF', async () => {
    const session = makeSession()

    await Promise.all([session.close(), session.close()])

    expect(mockQueryReturn).toHaveBeenCalledOnce()
    expect(session.status).toBe('closing')
  })

  it('close() interrupts an active turn and releases the Query only after its result is yielded', async () => {
    mockMessages = [makeAssistantMsg('processing'), makeResultMsg('error')]
    const session = makeSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn' })
    const gen = session.messages()
    await nextBusinessOutput(gen)

    await session.close()

    expect(mockInterrupt).toHaveBeenCalledOnce()
    expect(mockQueryReturn).not.toHaveBeenCalled()
    const result = await nextBusinessOutput(gen)
    expect(result.value?.raw).toMatchObject({ type: 'result' })
    expect(mockQueryReturn).not.toHaveBeenCalled()
    await nextBusinessOutput(gen)
    expect(mockQueryReturn).toHaveBeenCalled()
  })

  it('preserves the stream failure as primary when Query cleanup also fails', async () => {
    const streamError = new Error('Claude output stream failed')
    const cleanupError = new Error('Claude Query cleanup failed')
    mockStreamError = streamError
    mockQueryReturn.mockRejectedValue(cleanupError)
    const session = makeSession()

    const error = await (async () => {
      try {
        for await (const _output of session.messages()) {
          // drain
        }
      } catch (caught) {
        return caught
      }
    })()

    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([streamError, cleanupError])
  })

  it('does not promote the SDK duplicate post-result exit error to a close failure', async () => {
    mockMessages = [makeResultMsg('error')]
    mockQueryReturn.mockRejectedValue(
      new Error('Claude Code returned an error result: interrupted while closing the session'),
    )
    const session = makeSession()
    await session.prompt({ inputId: crypto.randomUUID(), text: 'start turn' })
    await session.close()

    const outputs = []
    for await (const output of session.messages()) {
      if ((output as { rawContentType?: string }).rawContentType !== 'control_fact')
        outputs.push(output)
    }

    expect(outputs).toHaveLength(1)
    expect(mockQueryReturn).toHaveBeenCalledOnce()
  })

  // ── 空 thinking 过滤 ──────────────────────────────────────────────

  it('纯空 thinking → raw 保留、normalized 为空数组', async () => {
    mockMessages = [makeThinkingMsg('')]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    // raw 完整保留（含空 thinking）
    expect(value!.raw).toEqual(makeThinkingMsg(''))
    // normalized 不产出
    expect(value!.normalized).toEqual([])
    expect(value!.rawContentType).toBe('sdk_message')
  })

  it('非空 thinking → raw 和 normalized 都保留', async () => {
    mockMessages = [makeThinkingMsg('我需要分析这段代码...')]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(value!.raw).toEqual(makeThinkingMsg('我需要分析这段代码...'))
    expect(value!.normalized).toHaveLength(1)
    expect(value!.normalized[0]).toEqual(makeThinkingMsg('我需要分析这段代码...'))
    expect(value!.rawContentType).toBe('sdk_message')
  })

  it('混合块（空 thinking + text）→ raw 保留、normalized 只含 text', async () => {
    const emptyThinking = { type: 'thinking', thinking: '', signature: 'sig-test' }
    const textBlock = { type: 'text', text: '这是正常回复' }

    mockMessages = [makeMixedMsg([emptyThinking, textBlock])]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    // raw 完整保留
    expect(value!.raw).toEqual(makeMixedMsg([emptyThinking, textBlock]))
    // normalized 只含 text block，空 thinking 被过滤
    expect(value!.normalized).toHaveLength(1)
    const normMsg = value!.normalized[0] as {
      type: string
      message: { content: Array<{ type: string }> }
    }
    expect(normMsg.type).toBe('assistant')
    expect(normMsg.message.content).toHaveLength(1)
    expect(normMsg.message.content[0]).toEqual(textBlock)
    expect(value!.rawContentType).toBe('sdk_message')
  })

  it('混合块（非空 thinking + text）→ raw 和 normalized 都完整保留', async () => {
    const thinkingBlock = {
      type: 'thinking',
      thinking: '我需要分析需求...',
      signature: 'sig-test',
    }
    const textBlock = { type: 'text', text: '分析结果如下...' }

    mockMessages = [makeMixedMsg([thinkingBlock, textBlock])]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(value!.raw).toEqual(makeMixedMsg([thinkingBlock, textBlock]))
    expect(value!.normalized).toHaveLength(1)
    const normMsg = value!.normalized[0] as {
      type: string
      message: { content: Array<{ type: string }> }
    }
    expect(normMsg.message.content).toHaveLength(2)
    expect(normMsg.message.content[0]).toEqual(thinkingBlock)
    expect(normMsg.message.content[1]).toEqual(textBlock)
    expect(value!.rawContentType).toBe('sdk_message')
  })

  it('空 thinking + tool_use → raw 保留、normalized 过滤空 thinking 保留 tool_use', async () => {
    const emptyThinking = { type: 'thinking', thinking: '  ', signature: 'sig-test' }
    const toolUse = { type: 'tool_use', id: 'toolu_001', name: 'Bash', input: {} }

    mockMessages = [makeMixedMsg([emptyThinking, toolUse])]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(value!.raw).toEqual(makeMixedMsg([emptyThinking, toolUse]))
    expect(value!.normalized).toHaveLength(1)
    const normMsg = value!.normalized[0] as {
      type: string
      message: { content: Array<{ type: string }> }
    }
    expect(normMsg.message.content).toHaveLength(1)
    expect(normMsg.message.content[0]).toEqual(toolUse)
  })

  it('普通 text 消息不做任何过滤', async () => {
    mockMessages = [makeAssistantMsg('普通的文本回复')]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    expect(value!.raw).toEqual(makeAssistantMsg('普通的文本回复'))
    expect(value!.normalized).toEqual([makeAssistantMsg('普通的文本回复')])
    expect(value!.rawContentType).toBe('sdk_message')
  })

  it.each(['thinking_tokens', 'task_started', 'task_notification'] as const)(
    'L1 fixture: preserves Claude system/%s as raw-only',
    async (subtype) => {
      const nativeMessage = { type: 'system', subtype } as SDKMessage
      mockMessages = [nativeMessage]
      const session = makeSession()

      const { value } = await session.messages().next()

      expect(value).toEqual({
        raw: nativeMessage,
        normalized: [],
        rawContentType: 'sdk_message',
      })
    },
  )

  it('raw 引用不被修改——过滤返回的 normalized 是新对象', async () => {
    const emptyThinking = { type: 'thinking', thinking: '', signature: 'sig-test' }
    const textBlock = { type: 'text', text: '实际回复' }
    const rawMsg = makeMixedMsg([emptyThinking, textBlock])

    mockMessages = [rawMsg]
    const session = makeSession()

    const gen = session.messages()
    const { value } = await gen.next()

    expect(value).toBeDefined()
    // raw 是同一引用
    expect(value!.raw).toBe(rawMsg)
    // raw 的 content 未被修改
    const rawContent = (rawMsg as { message: { content: Array<unknown> } }).message.content
    expect(rawContent).toHaveLength(2)
    expect(rawContent[0]).toEqual(emptyThinking)
    expect(rawContent[1]).toEqual(textBlock)
  })
})

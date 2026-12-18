import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { OpenCodeRuntimeSession } from '../../../src/runtime/opencode/OpenCodeRuntimeSession'
import { nextBusinessOutput } from '../../helpers/runtime-signals'

class MockEventStream implements AsyncGenerator<unknown> {
  private readonly queued: unknown[] = []
  private waiter: ((value: IteratorResult<unknown>) => void) | null = null
  private closed = false

  push(event: unknown): void {
    if (this.waiter) {
      const resolve = this.waiter
      this.waiter = null
      resolve({ value: event, done: false })
      return
    }
    this.queued.push(event)
  }

  async next(): Promise<IteratorResult<unknown>> {
    if (this.queued.length > 0) return { value: this.queued.shift(), done: false }
    if (this.closed) return { value: undefined, done: true }
    return new Promise((resolve) => {
      this.waiter = resolve
    })
  }

  async return(): Promise<IteratorResult<unknown>> {
    this.closed = true
    this.waiter?.({ value: undefined, done: true })
    this.waiter = null
    return { value: undefined, done: true }
  }

  async throw(error: unknown): Promise<IteratorResult<unknown>> {
    this.closed = true
    throw error
  }

  [Symbol.asyncIterator](): AsyncGenerator<unknown> {
    return this
  }
}

function createFixture(options?: { contextWindow?: number }) {
  const stream = new MockEventStream()
  const prompt = vi.fn().mockResolvedValue({ id: 'inbox-1' })
  const interrupt = vi.fn().mockResolvedValue(undefined)
  const permissionReply = vi.fn().mockResolvedValue(undefined)
  const subscribe = vi.fn((opts?: { signal?: AbortSignal }) => {
    opts?.signal?.addEventListener('abort', () => void stream.return(), { once: true })
    return stream
  })
  const client = {
    session: { prompt, interrupt },
    permission: { reply: permissionReply },
    event: { subscribe },
  }
  const close = vi.fn()
  let serverExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
  const session = new OpenCodeRuntimeSession({
    sessionId: 43792,
    opencodeSessionId: 'ses-current',
    client: client as never,
    ...(options?.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    serverInstance: {
      close,
      onExit(listener) {
        serverExit = listener
        return () => {
          serverExit = undefined
        }
      },
    },
  })
  return {
    close,
    interrupt,
    permissionReply,
    prompt,
    serverExit: () => serverExit,
    session,
    stream,
    subscribe,
  }
}

async function nextNormalized(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
  for (;;) {
    const next = await nextBusinessOutput(iterator)
    if (next.done) throw new Error('message stream ended before normalized output')
    if (next.value.normalized.length > 0) return next.value
  }
}

async function nextResult(iterator: AsyncIterator<RuntimeOutput>): Promise<RuntimeOutput> {
  for (;;) {
    const next = await nextBusinessOutput(iterator)
    if (next.done) throw new Error('message stream ended before result')
    if (next.value.normalized.some((message) => message.type === 'result')) return next.value
  }
}

const openSessions: OpenCodeRuntimeSession[] = []
async function startedFixture(options?: { contextWindow?: number }) {
  const fixture = createFixture(options)
  openSessions.push(fixture.session)
  fixture.stream.push({ type: 'server.connected', data: {} })
  await fixture.session.ready()
  return fixture
}

afterEach(async () => {
  for (const session of openSessions.splice(0)) await session.close()
})

describe('OpenCodeRuntimeSession v2 — 事件到消息', () => {
  it('text/reasoning/tool 事件映射到 normalized，execution.succeeded 收尾', async () => {
    const { prompt, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    expect(prompt).toHaveBeenCalledWith({
      sessionID: 'ses-current',
      text: 'hi',
      delivery: 'steer',
    })
    const iterator = session.messages()[Symbol.asyncIterator]()

    stream.push({
      type: 'session.step.started',
      data: { sessionID: 'ses-current', model: { providerID: 'p', id: 'm' } },
    })
    stream.push({
      type: 'session.reasoning.ended',
      data: { sessionID: 'ses-current', text: 'think' },
    })
    stream.push({ type: 'session.text.ended', data: { sessionID: 'ses-current', text: 'answer' } })
    stream.push({
      type: 'session.tool.input.started',
      data: { sessionID: 'ses-current', id: 't1', name: 'shell' },
    })
    stream.push({
      type: 'session.tool.called',
      data: { sessionID: 'ses-current', id: 't1', input: { command: 'echo hi' }, executed: false },
    })
    stream.push({
      type: 'session.tool.success',
      data: { sessionID: 'ses-current', id: 't1', content: [{ type: 'text', text: 'hi' }] },
    })
    stream.push({
      type: 'session.step.ended',
      data: {
        sessionID: 'ses-current',
        finish: 'stop',
        tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 0, write: 0 } },
      },
    })
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })

    const thinking = await nextNormalized(iterator)
    expect(thinking.normalized[0]).toMatchObject({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'think' }] },
    })
    const text = await nextNormalized(iterator)
    expect(text.normalized[0]).toMatchObject({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    })
    const toolUse = await nextNormalized(iterator)
    expect(toolUse.normalized[0]).toMatchObject({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'shell', input: { command: 'echo hi' } }],
      },
    })
    const toolResult = await nextNormalized(iterator)
    expect(toolResult.normalized[0]).toMatchObject({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hi' }],
      },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({
      type: 'result',
      subtype: 'success',
      is_error: false,
    })
  })

  it('策略：只处理当前 sessionID 的事件；tool.failed 产 is_error tool_result', async () => {
    const { session, stream } = await startedFixture({ contextWindow: 1000 })
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({ type: 'session.text.ended', data: { sessionID: 'other', text: 'ignore' } })
    stream.push({
      type: 'session.tool.input.started',
      data: { sessionID: 'ses-current', id: 't2', name: 'read' },
    })
    stream.push({
      type: 'session.tool.failed',
      data: { sessionID: 'ses-current', id: 't2', error: { message: 'denied' } },
    })
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })
    const toolResult = await nextNormalized(iterator)
    expect(toolResult.normalized[0]).toMatchObject({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't2', content: 'denied', is_error: true }],
      },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({ type: 'result', subtype: 'success' })
  })
})

describe('OpenCodeRuntimeSession v2 — 中断、错误与权限', () => {
  it('steer 在 turn-running 时继续走 prompt 且不产生新 result', async () => {
    const { prompt, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'first' })
    await session.prompt({ inputId: 'evt:2', text: 'steer' })
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenLastCalledWith({
      sessionID: 'ses-current',
      text: 'steer',
      delivery: 'steer',
    })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('interrupt 调 session.interrupt，execution.interrupted 映射为 interrupted result', async () => {
    const { interrupt, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    await session.interrupt()
    expect(interrupt).toHaveBeenCalledWith({ sessionID: 'ses-current' })
    stream.push({
      type: 'session.execution.interrupted',
      data: { sessionID: 'ses-current', reason: 'user' },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({
      type: 'result',
      subtype: 'success',
      terminal_reason: 'aborted_streaming',
    })
  })

  it('execution.failed 产 error result 但会话保持可用', async () => {
    const { prompt, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'session.execution.failed',
      data: {
        sessionID: 'ses-current',
        error: { type: 'provider.transport', message: 'network down' },
      },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'network down',
    })
    await session.prompt({ inputId: 'evt:2', text: 'retry' })
    expect(prompt).toHaveBeenCalledTimes(2)
  })

  it('failed 事件无 error 文本时给出非空兜底，不被空字符串覆盖', async () => {
    const { session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'session.step.failed',
      data: {
        sessionID: 'ses-current',
        assistantMessageID: 'msg-empty',
        finish: 'stop',
        error: { message: '   ', type: '' },
      },
    })
    stream.push({
      type: 'session.execution.failed',
      data: { sessionID: 'ses-current', error: {} },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'OpenCode execution failed',
    })
  })

  it('tool.failed 无 error 文本时给出非空兜底', async () => {
    const { session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'session.tool.failed',
      data: { sessionID: 'ses-current', id: 't-empty', error: { message: '', type: '' } },
    })
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })
    const toolResult = await nextNormalized(iterator)
    expect(toolResult.normalized[0]).toMatchObject({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't-empty',
            content: 'Unknown tool error',
            is_error: true,
          },
        ],
      },
    })
    await nextResult(iterator)
  })
  it('permission.asked 自动回复 always 并保留 raw', async () => {
    const { permissionReply, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'permission.asked',
      data: { id: 'perm-1', sessionID: 'ses-current', action: 'shell', resources: ['rm x'] },
    })
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })
    await nextResult(iterator)
    expect(permissionReply).toHaveBeenCalledWith({
      sessionID: 'ses-current',
      requestID: 'perm-1',
      decision: 'always',
    })
  })

  it('server 意外退出 → error result + 会话 dead', async () => {
    const { serverExit, session } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    serverExit()?.(1, null)
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({ type: 'result', is_error: true })
    await expect(session.prompt({ inputId: 'evt:2', text: 'x' })).resolves.toMatchObject({
      disposition: 'dropped',
      reason: 'session-dead',
    })
  })
})

describe('OpenCodeRuntimeSession v2 — 内容审查与用量', () => {
  it('首次 content-filter 自动继续一次；第二次拦截收尾报错', async () => {
    const { prompt, session, stream } = await startedFixture()
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'session.step.failed',
      data: {
        sessionID: 'ses-current',
        assistantMessageID: 'msg-a',
        finish: 'content-filter',
        error: { type: 'provider.content-filter', message: 'blocked' },
      },
    })
    // 首次拦截：发续跑提示，不结束 turn
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(String(prompt.mock.calls[1][0].text)).toContain('继续完成当前任务')
    // 第二次拦截（新 assistant message）→ 终止 turn 报错
    stream.push({
      type: 'session.step.failed',
      data: {
        sessionID: 'ses-current',
        assistantMessageID: 'msg-b',
        finish: 'content-filter',
        error: { type: 'provider.content-filter', message: 'blocked twice' },
      },
    })
    const result = await nextResult(iterator)
    expect(result.normalized[0]).toMatchObject({ type: 'result', is_error: true })
  })

  it('step.ended tokens 进入 context usage', async () => {
    const { session, stream } = await startedFixture({ contextWindow: 1000 })
    await session.prompt({ inputId: 'evt:1', text: 'hi' })
    const iterator = session.messages()[Symbol.asyncIterator]()
    stream.push({
      type: 'session.step.started',
      data: { sessionID: 'ses-current', model: { providerID: 'p', id: 'm' } },
    })
    stream.push({
      type: 'session.step.ended',
      data: {
        sessionID: 'ses-current',
        finish: 'stop',
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
      },
    })
    stream.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses-current' } })
    await nextResult(iterator)
    expect(await session.getContextUsage()).toMatchObject({
      status: 'available',
      usage: { totalTokens: 135, maxTokens: 1000, model: 'm', source: 'opencode.v2.step.tokens' },
    })
  })
})

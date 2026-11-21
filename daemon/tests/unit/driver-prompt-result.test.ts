/**
 * driver integration test: real startPromptDriver
 *
 * 新契约：prompt() 只回答 accepted/dropped/failed；「输入被消费」由 adapter 的
 * `InputConsumed(inputId)` 回执给出，driver 先注册 `waitForInputConsumed(inputId)` 再 prompt。
 * 回执前 close/dead（wait 返回 false）→ 不 commit；dropped/failed/prompt throw → fail closed。
 * 非 steer 型 runtime 在 commit 后等 turn 终态再 drain（保留 #43425 批处理）；steer 型不 hold。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTOMATIC_CONTEXT_RESET_ENV } from '../../src/session/context-reset'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/session-checkpoints.js', () => ({
  advanceConsumedEventId: vi.fn(),
  getOrCreateSessionCheckpoint: vi.fn(() => ({ lastConsumedEventId: 0 })),
}))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: vi.fn(() => ({ agentIds: [603396] })),
}))

import { advanceConsumedEventId } from '../../src/db/session-checkpoints'
import type { RuntimeSessionHandle } from '../../src/runtime/interface'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents } from '../../src/services/event-consumer'
import { startPromptDriver } from '../../src/services/runtime-session-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const NOW = Date.now()
const DRIVER_AGENT = { id: 529838, name: 'example', description: '' }
const DRIVER_REPO = {
  id: 323794,
  name: 'example-repo',
  repoType: 'git',
  gitUrl: null,
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
}
const DRIVER_TEAM = { id: 1, name: 'example-team', description: null }

function makeMockRegistry(overrides: Record<string, unknown> = {}) {
  const calls: { failed: string[] } = { failed: [] }
  return {
    markSessionFailed: vi.fn((sid: string, reason: string) => {
      calls.failed.push(`${sid}:${reason}`)
      return true
    }),
    calls,
    writeUserPrompt: vi.fn(),
    openSession: vi.fn(),
    setPromptDriver: vi.fn(),
    abandonInputConsumed: vi.fn(),
    // 上下文重置 gate 读取：默认非 idle / 计数未达阈值，保持原有行为。
    get: vi.fn(() => undefined),
    compactionCount: vi.fn(() => 0),
    turnSettledCount: vi.fn(() => 0),
    recordTurnBaseline: vi.fn(),
    recordBatchDrained: vi.fn(),
    turnBaseline: vi.fn(() => undefined),
    waitForInputConsumed: vi.fn(async () => 'consumed' as const),
    waitForTurnSettled: vi.fn(async () => {}),
    ...overrides,
  }
}

/** 可控回执/终态：wait 调用挂起，由测试显式释放。 */
function makeControllableRegistry() {
  const consumedWaiters: Array<(outcome: 'consumed' | 'unavailable') => void> = []
  const settledWaiters: Array<() => void> = []
  return {
    ...makeMockRegistry(),
    waitForInputConsumed: vi.fn(
      () => new Promise<'consumed' | 'unavailable'>((resolve) => consumedWaiters.push(resolve)),
    ),
    waitForTurnSettled: vi.fn(() => new Promise<void>((resolve) => settledWaiters.push(resolve))),
    releaseConsumed(outcome: 'consumed' | 'unavailable' = 'consumed'): void {
      consumedWaiters.shift()?.(outcome)
    },
    releaseSettled(): void {
      settledWaiters.shift()?.()
    },
    pendingConsumed(): number {
      return consumedWaiters.length
    },
  }
}

function makeEventStream(text: string) {
  const tq = new TurnQueue<QueuedTaskEvent>()
  tq.push({
    event: {
      id: 1,
      taskId: 1013,
      authorId: 114423,
      authorType: 'user',
      authorTaskId: null,
      createdAt: NOW,
      type: 'comment',
      content: text,
    } as TaskEvent,
    source: 'history',
  })
  tq.close()
  return consumeEvents({
    sessionId: 335153,
    agentId: 603396,
    turnQueue: tq,
    firstPromptContext: {
      task: { id: 1013, title: 'T' },
      agent: DRIVER_AGENT,
      repo: DRIVER_REPO,
      team: DRIVER_TEAM,
    },
  })
}

function makeEventQueueStream() {
  const tq = new TurnQueue<QueuedTaskEvent>()
  const stream = consumeEvents({
    sessionId: 335153,
    agentId: 603396,
    turnQueue: tq,
    firstPromptContext: {
      task: { id: 1013, title: 'T' },
      agent: DRIVER_AGENT,
      repo: DRIVER_REPO,
      team: DRIVER_TEAM,
    },
  })
  const close = () => tq.close()
  const push = (id: number, content: string) =>
    tq.push({
      event: {
        id,
        taskId: 1013,
        authorId: 114423,
        authorType: 'user',
        authorTaskId: null,
        createdAt: NOW + id,
        type: 'comment',
        content,
      } as TaskEvent,
      source: 'history',
    })
  return { stream, push, close }
}

describe('startPromptDriver (production)', () => {
  let session: RuntimeSessionHandle & { prompt: ReturnType<typeof vi.fn> }

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(advanceConsumedEventId).mockClear()
    session = {
      runtimeSessionId: 'runtime-s1',
      prompt: vi.fn(),
      interrupt: vi.fn(),
      close: vi.fn(),
    }
  })

  it('accepted + 消费回执 → commit 水位', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(registry.waitForInputConsumed).toHaveBeenCalledWith('s1', expect.stringMatching(/^evt:/))
    expect(advanceConsumedEventId).toHaveBeenCalled()
    expect(registry.recordBatchDrained).toHaveBeenCalledWith('s1')
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('回执前 close/dead → 不 commit（留待恢复重投）', async () => {
    const registry = makeMockRegistry({
      waitForInputConsumed: vi.fn(async () => 'unavailable' as const),
    })
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('accepted 但 durable checkpoint commit 失败 → Session failed', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    vi.mocked(advanceConsumedEventId).mockImplementationOnce(() => {
      throw new Error('sqlite disk full')
    })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('sqlite disk full'),
      expect.objectContaining({ message: 'sqlite disk full' }),
    )
  })

  it('对已投递的输入，prompt() 收到 inputId', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(session.prompt.mock.calls[0][0]).toMatchObject({ inputId: 'evt:1' })
  })

  it('非 steer 型 runtime：commit 后等 turn 终态再 drain（#43425 批处理）', async () => {
    const registry = makeControllableRegistry()
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const { stream, push, close } = makeEventQueueStream()
    const handle = startPromptDriver(stream, session, 's1', registry as any, true, undefined, false)

    push(1, 'event-alpha')
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1))
    expect(session.prompt.mock.calls[0][0].text).toContain('event-alpha')
    push(2, 'event-beta')
    push(3, 'event-gamma')
    registry.releaseConsumed('consumed') // 回执 → commit
    await vi.waitFor(() => expect(advanceConsumedEventId).toHaveBeenCalledTimes(1))

    // 终态前不再 drain：两条新事件合并
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(session.prompt).toHaveBeenCalledTimes(1)

    registry.releaseSettled()
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2))
    const merged = session.prompt.mock.calls[1][0].text
    expect(merged).toContain('event-beta')
    expect(merged).toContain('event-gamma')

    close()
    registry.releaseConsumed('consumed')
    await vi.waitFor(() => expect(registry.waitForTurnSettled).toHaveBeenCalledTimes(2))
    registry.releaseSettled()
    await handle.done
  })

  it('steer 型 runtime：commit 后不 hold，立即 drain 下一条', async () => {
    const registry = makeControllableRegistry()
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const { stream, push, close } = makeEventQueueStream()
    const handle = startPromptDriver(stream, session, 's1', registry as any, true, undefined, true)

    push(1, 'event-alpha')
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1))
    push(2, 'steer-me')
    registry.releaseConsumed('consumed')
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2))
    expect(registry.waitForTurnSettled).not.toHaveBeenCalled()

    close()
    registry.releaseConsumed('consumed')
    await handle.done
  })

  it('dropped → fail closed，不 commit', async () => {
    const registry = makeMockRegistry()
    const onFailed = vi.fn()
    session.prompt.mockResolvedValueOnce({ disposition: 'dropped', reason: 'session-closing' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      onFailed,
    )
    await handle.done

    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.abandonInputConsumed).toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      'prompt() dropped before acceptance: session-closing',
      expect.objectContaining({ message: 'prompt() dropped before acceptance: session-closing' }),
    )
    expect(onFailed).toHaveBeenCalled()
  })

  it('failed → no commit, markSessionFailed', async () => {
    const registry = makeMockRegistry()
    const onFailed = vi.fn()
    session.prompt.mockResolvedValue({ disposition: 'failed', reason: '401 unauthorized' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      onFailed,
    )
    await handle.done

    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.abandonInputConsumed).toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('401 unauthorized'),
      expect.objectContaining({ message: expect.stringContaining('401 unauthorized') }),
    )
    expect(onFailed).toHaveBeenCalled()
  })

  it('prompt() throw → markSessionFailed with driver error', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockRejectedValue(new Error('connection broken'))
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('connection broken'),
      expect.objectContaining({ message: 'connection broken' }),
    )
  })

  it('压缩计数达阈值且 idle → turn 启动前拦截，不消费、不 commit', async () => {
    vi.stubEnv(AUTOMATIC_CONTEXT_RESET_ENV, '1')
    const registry = makeMockRegistry({
      get: vi.fn(() => ({ status: 'idle' })),
      compactionCount: vi.fn(() => 2),
    })
    const requestContextReset = vi.fn(async () => ({ kind: 'reset' as const }))
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      undefined,
      false,
      requestContextReset,
    )
    await handle.done

    expect(requestContextReset).toHaveBeenCalledWith('s1')
    expect(registry.writeUserPrompt).not.toHaveBeenCalled()
    expect(session.prompt).not.toHaveBeenCalled()
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.recordBatchDrained).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('默认关闭自动重置：计数达阈值也照常 prompt', async () => {
    const registry = makeMockRegistry({
      get: vi.fn(() => ({ status: 'idle' })),
      compactionCount: vi.fn(() => 2),
    })
    const requestContextReset = vi.fn(async () => ({ kind: 'reset' as const }))
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      undefined,
      false,
      requestContextReset,
    )
    await handle.done

    expect(requestContextReset).not.toHaveBeenCalled()
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('计数达阈值但 turn 运行中（非 idle）→ 不拦截，避免打断在途 turn', async () => {
    vi.stubEnv(AUTOMATIC_CONTEXT_RESET_ENV, '1')
    const registry = makeMockRegistry({
      get: vi.fn(() => ({
        status: 'turn_running',
        turnActive: true,
        subagentActive: false,
        jobActive: false,
      })),
      compactionCount: vi.fn(() => 2),
    })
    const requestContextReset = vi.fn(async () => ({ kind: 'reset' as const }))
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      undefined,
      false,
      requestContextReset,
    )
    await handle.done

    expect(requestContextReset).not.toHaveBeenCalled()
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('计数达阈值但 turn_error + 后台命令 → 不拦截，避免 reset 杀掉后台任务', async () => {
    vi.stubEnv(AUTOMATIC_CONTEXT_RESET_ENV, '1')
    const registry = makeMockRegistry({
      get: vi.fn(() => ({
        status: 'turn_error',
        turnActive: false,
        subagentActive: false,
        jobActive: true,
      })),
      compactionCount: vi.fn(() => 2),
    })
    const requestContextReset = vi.fn(async () => ({ kind: 'reset' as const }))
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      undefined,
      false,
      requestContextReset,
    )
    await handle.done

    expect(requestContextReset).not.toHaveBeenCalled()
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('重置请求耗尽失败 → markSessionFailed（不静默）', async () => {
    vi.stubEnv(AUTOMATIC_CONTEXT_RESET_ENV, '1')
    const registry = makeMockRegistry({
      get: vi.fn(() => ({ status: 'idle' })),
      compactionCount: vi.fn(() => 2),
    })
    const requestContextReset = vi.fn(async () => ({
      kind: 'failed' as const,
      reason: 'server unreachable',
    }))
    session.prompt.mockResolvedValue({ disposition: 'accepted' })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      undefined,
      false,
      requestContextReset,
    )
    await handle.done

    expect(session.prompt).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('server unreachable'),
      expect.anything(),
    )
  })

  it('Registry 已在关闭时不再通知外层生命周期', async () => {
    const registry = makeMockRegistry()
    registry.markSessionFailed.mockReturnValue(false)
    const onFailed = vi.fn()
    session.prompt.mockRejectedValue(new Error('connection closed during termination'))
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      onFailed,
    )
    await handle.done

    expect(registry.markSessionFailed).toHaveBeenCalledOnce()
    expect(onFailed).not.toHaveBeenCalled()
  })
})

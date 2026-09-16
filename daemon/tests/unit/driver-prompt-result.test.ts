/**
 * #190 driver integration test: real startPromptDriver
 *
 * 覆盖生产函数 startPromptDriver 对 PromptResult 每种 disposition 的处理：
 * started/steered/queued → commit 水位（turn 状态由 Runtime 的 TurnStarted/TurnEnded 事实驱动，
 * driver 不再推断）；
 * dropped / failed / prompt() throw → 不 commit + fail closed。
 *
 * markSessionFailed 本身产生的 terminal error 事件（{code:'SESSION_FAILED'}）
 * 由 tests/session/registry.test.ts 用真实 SessionRegistry 覆盖。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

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
  repoType: 'git',
  gitUrl: null,
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
}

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
    turnStartedCount: vi.fn(() => 0),
    turnSettledCount: vi.fn(() => 0),
    waitForTurnStarted: vi.fn(async () => true),
    waitForTurnSettled: vi.fn(async () => {}),
    ...overrides,
  }
}

/** 可控 turn 边界：每次 wait 调用挂起，由测试显式释放，用来观察批处理窗口。 */
function makeControllableRegistry() {
  const startedWaiters: Array<(began: boolean) => void> = []
  const settledWaiters: Array<() => void> = []
  return {
    ...makeMockRegistry(),
    waitForTurnStarted: vi.fn(
      () => new Promise<boolean>((resolve) => startedWaiters.push(resolve)),
    ),
    waitForTurnSettled: vi.fn(() => new Promise<void>((resolve) => settledWaiters.push(resolve))),
    releaseStarted(began = true): void {
      startedWaiters.shift()?.(began)
    },
    releaseSettled(): void {
      settledWaiters.shift()?.()
    },
    pendingStarted(): number {
      return startedWaiters.length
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
      authorType: 'human',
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
    firstPromptContext: { task: { id: 1013, title: 'T' }, agent: DRIVER_AGENT, repo: DRIVER_REPO },
  })
}

describe('startPromptDriver (production)', () => {
  let session: RuntimeSessionHandle & { prompt: ReturnType<typeof vi.fn> }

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

  it('started-turn → commit 水位（turn 状态不再由 driver 推断）', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'started-turn' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(advanceConsumedEventId).toHaveBeenCalled() // commit called
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('accepted but durable checkpoint commit fails → Session failed and turn never runs', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'started-turn' })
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

  it('steered-turn → commit 水位', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'steered-turn' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(advanceConsumedEventId).toHaveBeenCalled()
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('queued → 只在该批输入真正开始 turn（TurnStarted）后才 commit 水位', async () => {
    const registry = makeControllableRegistry()
    session.prompt.mockResolvedValue({ disposition: 'queued' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)

    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1))
    expect(registry.pendingStarted()).toBe(1)
    expect(advanceConsumedEventId).not.toHaveBeenCalled() // 入队 ≠ 开始 turn

    registry.releaseStarted(true)
    await vi.waitFor(() => expect(advanceConsumedEventId).toHaveBeenCalledTimes(1))
    registry.releaseSettled()
    await handle.done

    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('queued 但会话在 turn 开始前不可用 → 不 commit 水位（留待恢复后重投）', async () => {
    const registry = makeMockRegistry({ waitForTurnStarted: vi.fn(async () => false) })
    session.prompt.mockResolvedValue({ disposition: 'queued' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.waitForTurnSettled).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('turn 运行期间到达的多个事件合并成一条 prompt，turn 终态后才再次 drain', async () => {
    const registry = makeControllableRegistry()
    session.prompt.mockResolvedValue({ disposition: 'queued' })
    const tq = new TurnQueue<QueuedTaskEvent>()
    const push = (id: number, content: string) =>
      tq.push({
        event: {
          id,
          taskId: 1013,
          authorId: 114423,
          authorType: 'human',
          authorTaskId: null,
          createdAt: NOW + id,
          type: 'comment',
          content,
        } as TaskEvent,
        source: 'history',
      })
    push(1, 'event-alpha')
    const stream = consumeEvents({
      sessionId: 335153,
      agentId: 603396,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 1013, title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
      },
    })
    const handle = startPromptDriver(stream, session, 's1', registry as any)

    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1))
    expect(session.prompt.mock.calls[0][0].text).toContain('event-alpha')

    // 第 1 个 turn 仍在运行：期间到达两条事件，不应各自成 turn
    push(2, 'event-beta')
    push(3, 'event-gamma')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(session.prompt).toHaveBeenCalledTimes(1)

    registry.releaseStarted(true) // TurnStarted：水位推进
    await vi.waitFor(() => expect(advanceConsumedEventId).toHaveBeenCalledTimes(1))
    registry.releaseSettled() // TurnEnded：才回 drainAll
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2))

    const merged = session.prompt.mock.calls[1][0].text
    expect(merged).toContain('event-beta')
    expect(merged).toContain('event-gamma')

    // 合并批次的 turn 边界：等 driver 挂上 waiter 后再逐个释放
    registry.releaseStarted(true)
    await vi.waitFor(() => expect(advanceConsumedEventId).toHaveBeenCalledTimes(2))
    tq.close()
    registry.releaseSettled()
    await handle.done
    expect(session.prompt).toHaveBeenCalledTimes(2)
  })

  it('dropped Worker prompt admission fails closed without committing or requesting a later batch', async () => {
    const registry = makeMockRegistry()
    const onFailed = vi.fn()
    session.prompt.mockResolvedValueOnce({ disposition: 'dropped', reason: 'session-closing' })
    const tq = new TurnQueue<QueuedTaskEvent>()
    for (const id of [1, 2]) {
      tq.push({
        event: {
          id,
          taskId: 1013,
          authorId: 114423,
          authorType: 'human',
          authorTaskId: null,
          createdAt: NOW + id,
          type: 'comment',
          content: `event-${id}`,
        } as TaskEvent,
        source: 'history',
      })
    }
    tq.close()
    const stream = consumeEvents({
      sessionId: 335153,
      agentId: 603396,
      turnQueue: tq,
      firstPromptContext: {
        task: { id: 1013, title: 'T' },
        agent: DRIVER_AGENT,
        repo: DRIVER_REPO,
      },
    })
    const handle = startPromptDriver(stream, session, 's1', registry as any, true, onFailed)
    await handle.done

    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      'prompt() dropped before acceptance: session-closing',
      expect.objectContaining({ message: 'prompt() dropped before acceptance: session-closing' }),
    )
    expect(onFailed).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'prompt() dropped before acceptance: session-closing' }),
    )
  })

  it('failed Worker prompt admission → no commit, no turn-running, markSessionFailed called', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'failed', reason: '401 unauthorized' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(advanceConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('401 unauthorized'),
      expect.objectContaining({ message: expect.stringContaining('401 unauthorized') }),
    )
  })

  it('failed prompt admission closes Registry gate and notifies Session lifecycle failure', async () => {
    const registry = makeMockRegistry()
    const onFailed = vi.fn()
    session.prompt.mockResolvedValue({ disposition: 'failed', reason: 'runtime rejected input' })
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
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      'prompt() failed: runtime rejected input',
      expect.objectContaining({ message: 'prompt() failed: runtime rejected input' }),
    )
    expect(onFailed).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'prompt() failed: runtime rejected input' }),
    )
  })

  it('durable commit failure closes Registry gate and notifies Session lifecycle failure', async () => {
    const registry = makeMockRegistry()
    const onFailed = vi.fn()
    session.prompt.mockResolvedValue({ disposition: 'started-turn' })
    vi.mocked(advanceConsumedEventId).mockImplementationOnce(() => {
      throw new Error('sqlite disk full')
    })
    const handle = startPromptDriver(
      makeEventStream('hello'),
      session,
      's1',
      registry as any,
      true,
      onFailed,
    )
    await handle.done

    expect(registry.markSessionFailed).toHaveBeenCalled()
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ message: 'sqlite disk full' }))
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

  it('does not notify the outer lifecycle when the Registry is already closing', async () => {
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

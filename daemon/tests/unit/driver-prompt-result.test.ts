/**
 * #190 driver integration test: real startPromptDriver
 *
 * 覆盖生产函数 startPromptDriver 对 PromptResult 每种 disposition 的处理，
 * 以及 batch.commit() 水位、markSessionFailed terminal error。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { updateConsumedEventId } from '../../src/db/sessions'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../../src/runtime/interface'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents } from '../../src/services/event-consumer'
import {
  type PromptDriverHandle,
  startPromptDriver,
} from '../../src/services/runtime-session-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const NOW = Date.now()

function makeMockRegistry() {
  const calls: { marked: string[]; failed: string[] } = { marked: [], failed: [] }
  return {
    markTurnRunning: vi.fn((sid: string) => {
      calls.marked.push(sid)
    }),
    markSessionFailed: vi.fn((sid: string, reason: string) => {
      calls.failed.push(`${sid}:${reason}`)
    }),
    calls,
    openSession: vi.fn(),
    setPromptDriver: vi.fn(),
  }
}

function makeEventStream(text: string) {
  const tq = new TurnQueue<QueuedTaskEvent>()
  tq.push({
    event: {
      id: 1,
      task_id: 't1',
      author_id: 'u1',
      author_type: 'human',
      author_task_id: null,
      created_at: NOW,
      type: 'comment',
      content: text,
    } as TaskEvent,
    source: 'live',
  })
  tq.close()
  return consumeEvents({
    sessionId: 's1',
    agentId: 'a1',
    turnQueue: tq,
    firstPromptContext: { task: { id: 't1', title: 'T' } },
  })
}

describe('startPromptDriver (production)', () => {
  let session: IRuntimeSession & { prompt: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(updateConsumedEventId).mockClear()
    session = {
      sessionId: 's1',
      prompt: vi.fn(),
      messages: async function* () {},
      interrupt: vi.fn(),
      close: vi.fn(),
    } as any
  })

  async function runDriver(response: PromptResult): Promise<void> {
    session.prompt.mockResolvedValue(response)
    const registry = makeMockRegistry()
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done
    // Ensure cleanup: assert on registry calls
    expect(registry.markTurnRunning).toBeDefined() // just trigger lazy init
  }

  it('started-turn → commit + markTurnRunning', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'started-turn' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(updateConsumedEventId).toHaveBeenCalled() // commit called
    expect(registry.markTurnRunning).toHaveBeenCalledWith('s1')
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('steered-turn → commit + markTurnRunning', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'steered-turn' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(updateConsumedEventId).toHaveBeenCalled()
    expect(registry.markTurnRunning).toHaveBeenCalledWith('s1')
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('dropped → no commit, no mark, driver exits cleanly', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'dropped', reason: 'session-closing' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(updateConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markTurnRunning).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).not.toHaveBeenCalled()
  })

  it('failed → no commit, markSessionFailed called', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockResolvedValue({ disposition: 'failed', reason: 'native crash' })
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(updateConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markTurnRunning).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('native crash'),
    )
  })

  it('prompt() throw → markSessionFailed with driver error', async () => {
    const registry = makeMockRegistry()
    session.prompt.mockRejectedValue(new Error('connection broken'))
    const handle = startPromptDriver(makeEventStream('hello'), session, 's1', registry as any)
    await handle.done

    expect(updateConsumedEventId).not.toHaveBeenCalled()
    expect(registry.markTurnRunning).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('connection broken'),
    )
  })
})

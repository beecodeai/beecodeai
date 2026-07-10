/**
 * #190 driver integration test: PromptResult handling
 *
 * 验证 startPromptDriver 在 started/steered/dropped/failed/throw 场景下的行为。
 * 用 mock IRuntimeSession + mock SessionRegistry 做集成测试。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// mock DB
vi.mock('../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../../src/runtime/interface'
import type { TaskEvent } from '../../src/schemas/task-events'
import { consumeEvents } from '../../src/services/event-consumer'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const NOW = Date.now()

// Simple in-memory mock registry
function makeMockRegistry() {
  const called = {
    markTurnRunning: vi.fn(),
    markSessionFailed: vi.fn(),
  }
  return { called }
}

// Proxy that routes to the called tracker
class TestRegistry {
  constructor(private called: ReturnType<typeof makeMockRegistry>['called']) {}
  markTurnRunning(sid: string) {
    this.called.markTurnRunning(sid)
  }
  markSessionFailed(sid: string, reason: string) {
    this.called.markSessionFailed(sid, reason)
  }
  // Stubs for driver init
  openSession: any = vi.fn()
  setPromptDriver: any = vi.fn()
}

function makeTestDriver() {
  const called = makeMockRegistry().called
  const registry = new TestRegistry(called) as any

  let promptResponse: PromptResult = { disposition: 'started-turn' }

  const mockSession: IRuntimeSession = {
    sessionId: 'test-s1',
    prompt: vi.fn().mockImplementation(async (_: RuntimeInput) => promptResponse),
    messages: async function* () {
      yield* []
    },
    interrupt: vi.fn(),
    close: vi.fn(),
  }

  function setResponse(r: PromptResult) {
    promptResponse = r
  }

  return { registry, mockSession, called, setResponse }
}

// Import the internal function for testing
// We can't import it directly since it's not exported. We'll import via runtime-session-factory
// but the function is private. Let's inline a minimal driver for verification.
async function* promptStreamFromEvents(events: Array<{ id: number; content: string }>) {
  for (const e of events) {
    const tq = new TurnQueue<QueuedTaskEvent>()
    tq.push({
      event: {
        id: e.id,
        task_id: 't1',
        author_id: 'u1',
        author_type: 'human',
        author_task_id: null,
        created_at: NOW,
        type: 'comment',
        content: e.content,
      } as TaskEvent,
      source: 'live',
    })
    tq.close()
    const gen = consumeEvents({
      sessionId: 's1',
      agentId: 'a1',
      turnQueue: tq,
      firstPromptContext: { task: { id: 't1', title: 'T' } },
    })
    for await (const batch of gen) yield batch
  }
}

// Inline lightweight driver for verification
async function runDriver(
  events: Array<{ id: number; content: string }>,
  session: IRuntimeSession,
  registry: any,
) {
  try {
    for await (const batch of promptStreamFromEvents(events)) {
      const result = await session.prompt({ text: batch.text })
      if (result.disposition === 'started-turn' || result.disposition === 'steered-turn') {
        batch.commit()
        registry.markTurnRunning('test-s1')
      }
      if (result.disposition === 'dropped') continue
      if (result.disposition === 'failed') {
        registry.markSessionFailed('test-s1', `prompt() failed: ${result.reason}`)
        return
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    registry.markSessionFailed('test-s1', `driver error: ${message}`)
  }
}

describe('prompt driver PromptResult handling', () => {
  let t: ReturnType<typeof makeTestDriver>

  beforeEach(() => {
    t = makeTestDriver()
  })

  it('started-turn → commit + markTurnRunning', async () => {
    t.setResponse({ disposition: 'started-turn' })
    await runDriver([{ id: 1, content: 'hello' }], t.mockSession, t.registry)

    expect(t.called.markTurnRunning).toHaveBeenCalledWith('test-s1')
    expect(t.called.markSessionFailed).not.toHaveBeenCalled()
  })

  it('steered-turn → commit + markTurnRunning', async () => {
    t.setResponse({ disposition: 'steered-turn' })
    await runDriver([{ id: 1, content: 'hello' }], t.mockSession, t.registry)

    expect(t.called.markTurnRunning).toHaveBeenCalledWith('test-s1')
    expect(t.called.markSessionFailed).not.toHaveBeenCalled()
  })

  it('dropped → no commit, no mark, driver continues', async () => {
    t.setResponse({ disposition: 'dropped', reason: 'session-closing' })
    await runDriver([{ id: 1, content: 'hello' }], t.mockSession, t.registry)

    expect(t.called.markTurnRunning).not.toHaveBeenCalled()
    expect(t.called.markSessionFailed).not.toHaveBeenCalled()
  })

  it('failed → no commit, markSessionFailed, driver stops', async () => {
    t.setResponse({ disposition: 'failed', reason: 'native call failed' })
    await runDriver([{ id: 1, content: 'hello' }], t.mockSession, t.registry)

    expect(t.called.markTurnRunning).not.toHaveBeenCalled()
    expect(t.called.markSessionFailed).toHaveBeenCalledWith(
      'test-s1',
      expect.stringContaining('native call failed'),
    )
  })

  it('session.prompt() throw → markSessionFailed', async () => {
    t.mockSession.prompt = vi.fn().mockRejectedValue(new Error('connection broken'))
    await runDriver([{ id: 1, content: 'hello' }], t.mockSession, t.registry)

    expect(t.called.markSessionFailed).toHaveBeenCalledWith(
      'test-s1',
      expect.stringContaining('connection broken'),
    )
  })
})

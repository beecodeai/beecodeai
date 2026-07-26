/**
 * RuntimeSessionHandle local 闭环：真实 factory + registry，Runtime 本身用可控 local 实现替代。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession, RuntimeOutput } from '../../src/runtime/interface'
import { createRuntimeSession } from '../../src/services/runtime-session-factory'
import { SessionRegistry } from '../../src/session/registry'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  consumeEvents: vi.fn(),
  updateRuntimeSessionId: vi.fn(),
  createScope: vi.fn(),
  unregisterScope: vi.fn(),
  storeRows: [] as Array<Record<string, unknown>>,
  nextSeq: 1,
  storeAppend: vi.fn(),
}))

vi.mock('../../src/runtime/manager', () => ({
  getRuntimeManager: () => ({ getRuntime: () => ({ createSession: mocks.createSession }) }),
}))
vi.mock('../../src/services/event-consumer', () => ({
  consumeEvents: (...args: unknown[]) => mocks.consumeEvents(...args),
}))
vi.mock('../../src/db/sessions', () => ({ updateRuntimeSessionId: mocks.updateRuntimeSessionId }))
vi.mock('../../src/resources/resource-guard-singleton', () => ({
  getResourceGuard: () => ({
    createScope: mocks.createScope,
    unregisterScope: mocks.unregisterScope,
  }),
}))
vi.mock('../../src/services/task-paths', () => ({ taskSessionsDir: () => '/sessions' }))
vi.mock('../../src/session/message-store/sqlite-store', () => ({
  SessionMessageWriter: function SessionMessageWriter(sessionId: string) {
    return {
      append: mocks.storeAppend,
      close: vi.fn(),
      sessionId,
    }
  },
  SessionMessageReader: function SessionMessageReader(sessionId: string) {
    return {
      maxSeq: () => mocks.nextSeq - 1,
      listAfter: (afterSeq: number, throughSeq: number) =>
        mocks.storeRows.filter((row) => row.seq > afterSeq && row.seq <= throughSeq),
      close: vi.fn(),
      sessionId,
    }
  },
}))

function eventStream(commits: ReturnType<typeof vi.fn>[]) {
  return (async function* () {
    for (const [index, commit] of commits.entries()) {
      yield { text: `hello ${index + 1}`, commit } as never
    }
  })()
}

describe('RuntimeSessionHandle local factory → registry integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.storeRows = []
    mocks.nextSeq = 1
    mocks.storeAppend.mockImplementation((raw, normalized, controlFacts = []) => {
      const rawSeq = mocks.nextSeq++
      mocks.storeRows.push({
        sessionId: 's',
        seq: rawSeq,
        kind: 'raw',
        contentType: raw.contentType,
        content: JSON.parse(raw.content),
        runtimeType: raw.runtimeType,
        refSeq: null,
        createdAt: raw.createdAt ?? Date.now(),
      })
      const normalizedMessages = normalized.map((item: any) => {
        const seq = mocks.nextSeq++
        const row = {
          sessionId: 's',
          seq,
          kind: 'normalized' as const,
          contentType: item.contentType,
          content: JSON.parse(item.content),
          runtimeType: item.runtimeType,
          refSeq: rawSeq,
          createdAt: item.createdAt ?? Date.now(),
        }
        mocks.storeRows.push(row)
        return row
      })
      for (const fact of controlFacts) {
        mocks.storeRows.push({
          sessionId: 's',
          seq: mocks.nextSeq++,
          kind: 'raw',
          contentType: 'control_fact',
          content: JSON.parse(fact.content),
          runtimeType: fact.runtimeType,
          refSeq: null,
          createdAt: fact.createdAt ?? Date.now(),
        })
      }
      return {
        rawSeq,
        normalizedSeqs: normalizedMessages.map((row: any) => row.seq),
        normalizedMessages,
        committedThrough: mocks.nextSeq - 1,
      }
    })
  })

  it.each([
    'claude',
    'codex',
    'pi',
  ])('%s keeps control on the Handle while local output remains in the Runtime session', async (runtimeType) => {
    let releaseOutput!: () => void
    const outputReady = new Promise<void>((resolve) => {
      releaseOutput = resolve
    })
    const interrupt = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const runtimeSession: IRuntimeSession = {
      sessionId: `sdk-${runtimeType}`,
      runtimeSessionId: `native-${runtimeType}`,
      prompt: vi.fn(async () => ({ disposition: 'started-turn' as const })),
      async *messages(): AsyncIterable<RuntimeOutput> {
        await outputReady
        yield {
          raw: { type: 'result', subtype: 'success', is_error: false },
          normalized: [{ type: 'result', subtype: 'success', is_error: false } as unknown as never],
          rawContentType: 'result',
        }
      },
      interrupt,
      close,
    }
    const scope = {
      sessionId: `s-${runtimeType}`,
      kill: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
    const firstCommit = vi.fn()
    const secondCommit = vi.fn()
    mocks.createSession.mockResolvedValue(runtimeSession)
    mocks.createScope.mockResolvedValue(scope)
    mocks.consumeEvents.mockReturnValue(eventStream([firstCommit, secondCommit]))

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const turnQueue = new TurnQueue<QueuedTaskEvent>()
    await createRuntimeSession({
      registry,
      sessionId: `s-${runtimeType}`,
      agentId: 'a1',
      taskId: 't1',
      workdir: '/workdir',
      context: undefined,
      providerEnv: {},
      firstPromptContext: { task: { id: 't1', title: 'T' } },
      turnQueue,
      runtimeType,
      isResume: false,
      runtimeSessionId: undefined,
      db: {} as never,
    })

    await vi.waitFor(() => expect(runtimeSession.prompt).toHaveBeenCalledTimes(2))
    expect(runtimeSession.prompt).toHaveBeenNthCalledWith(1, { text: 'hello 1' })
    expect(runtimeSession.prompt).toHaveBeenNthCalledWith(2, { text: 'hello 2' })
    const entry = registry.get(`s-${runtimeType}`)!
    expect(entry.session.runtimeSessionId).toBe(`native-${runtimeType}`)
    expect(entry.session).not.toHaveProperty('messages')
    expect(mocks.updateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      `s-${runtimeType}`,
      `native-${runtimeType}`,
    )
    expect(firstCommit).toHaveBeenCalledOnce()
    expect(secondCommit).toHaveBeenCalledOnce()

    releaseOutput()
    await vi.waitFor(() => expect(mocks.storeAppend).toHaveBeenCalled())

    await registry.interrupt(`s-${runtimeType}`)
    await registry.close(`s-${runtimeType}`)
    expect(interrupt).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })
})

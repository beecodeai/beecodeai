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
  createRuntimeWorkerSession: vi.fn(),
  getRuntime: vi.fn(),
}))

vi.mock('../../src/runtime/manager', () => ({
  getRuntimeManager: () => ({ getRuntime: mocks.getRuntime }),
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
vi.mock('../../src/runtime/worker/pi-worker-runtime', () => ({
  createRuntimeWorkerSession: (...args: unknown[]) => mocks.createRuntimeWorkerSession(...args),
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
    mocks.getRuntime.mockReturnValue({ createSession: mocks.createSession })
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

  it('codex keeps control on the Handle while local output remains in the Runtime session', async () => {
    const runtimeType = 'codex'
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
      waitUntilEmpty: vi.fn(async () => true),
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
    await expect(registry.close(`s-${runtimeType}`)).resolves.toBe('drained')
    expect(interrupt).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(scope.waitUntilEmpty).toHaveBeenCalledWith(3_000)
    expect(scope.kill).not.toHaveBeenCalled()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it.each([
    'pi',
    'claude',
  ])('routes %s through the managed Worker handle without daemon-side prompt writes', async (runtimeType) => {
    const prompt = vi.fn().mockResolvedValue({ disposition: 'started-turn' })
    const workerHandle = {
      runtimeSessionId: `${runtimeType}-worker-native`,
      prompt,
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn(),
    }
    const activate = vi.fn()
    const abort = vi.fn()
    const scope = {
      sessionId: `s-${runtimeType}`,
      attachPid: vi.fn(),
      kill: vi.fn(),
      close: vi.fn(),
    }
    const commit = vi.fn()
    mocks.createScope.mockResolvedValue(scope)
    mocks.createRuntimeWorkerSession.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: `/sessions/s-${runtimeType}.sqlite`,
      activate,
      abort,
    })
    mocks.consumeEvents.mockReturnValue(eventStream([commit]))

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const turnQueue = new TurnQueue<QueuedTaskEvent>()
    registry.registerPlaceholder(`s-${runtimeType}`)
    registry.attachTurnQueue(`s-${runtimeType}`, [])
    await createRuntimeSession({
      registry,
      sessionId: `s-${runtimeType}`,
      agentId: 'a1',
      taskId: 't1',
      workdir: '/workdir',
      context: undefined,
      providerEnv: { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'model', OPENAI_BASE_URL: 'url' },
      firstPromptContext: { task: { id: 't1', title: 'T' } },
      turnQueue,
      runtimeType,
      isResume: false,
      runtimeSessionId: undefined,
      db: {} as never,
    })

    await vi.waitFor(() => expect(prompt).toHaveBeenCalledWith({ text: 'hello 1' }))
    expect(commit).toHaveBeenCalledOnce()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.createRuntimeWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: `s-${runtimeType}`, runtimeType, scope, registry }),
    )
    expect(mocks.storeAppend).not.toHaveBeenCalled()
    expect(registry.get(`s-${runtimeType}`)?.messageWriter).toBeUndefined()
    expect(mocks.updateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      `s-${runtimeType}`,
      `${runtimeType}-worker-native`,
    )
    expect(activate).toHaveBeenCalledOnce()
    expect(abort).not.toHaveBeenCalled()
  })

  it('routes Kimi through the managed Worker handle without loading a local runtime', async () => {
    const workerHandle = {
      runtimeSessionId: 'kimi-worker-native',
      prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn(),
    }
    const scope = { sessionId: 's-kimi', attachPid: vi.fn(), kill: vi.fn(), close: vi.fn() }
    mocks.createScope.mockResolvedValue(scope)
    mocks.createRuntimeWorkerSession.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: '/sessions/s-kimi.sqlite',
      activate: vi.fn(),
      abort: vi.fn(),
    })

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s-kimi')
    registry.attachTurnQueue('s-kimi', [])
    await createRuntimeSession({
      registry,
      sessionId: 's-kimi',
      agentId: 'a1',
      taskId: 't1',
      workdir: '/workdir',
      context: undefined,
      providerEnv: { KIMI_API_KEY: 'key' },
      firstPromptContext: { task: { id: 't1', title: 'T' } },
      turnQueue: new TurnQueue<QueuedTaskEvent>(),
      runtimeType: 'kimicode',
      isResume: true,
      runtimeSessionId: 'old-kimi-id',
      db: {} as never,
    })

    expect(mocks.getRuntime).not.toHaveBeenCalled()
    expect(mocks.createRuntimeWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeType: 'kimicode', runtimeSessionId: 'old-kimi-id', scope }),
    )
    expect(mocks.updateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-kimi',
      'kimi-worker-native',
    )
  })

  it('routes OpenCode through the managed Worker handle without loading its V2 runtime in the daemon', async () => {
    const workerHandle = {
      runtimeSessionId: 'opencode-worker-native',
      prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn(),
    }
    const scope = { sessionId: 's-opencode', attachPid: vi.fn(), kill: vi.fn(), close: vi.fn() }
    mocks.createScope.mockResolvedValue(scope)
    mocks.createRuntimeWorkerSession.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: '/sessions/s-opencode.sqlite',
      activate: vi.fn(),
      abort: vi.fn(),
    })

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s-opencode')
    registry.attachTurnQueue('s-opencode', [])
    await createRuntimeSession({
      registry,
      sessionId: 's-opencode',
      agentId: 'a1',
      taskId: 't1',
      workdir: '/workdir',
      context: undefined,
      providerEnv: {
        OPENCODE_PROVIDER_ID: 'provider-a',
        OPENAI_API_KEY: 'key',
        OPENAI_MODEL: 'model',
        OPENAI_BASE_URL: 'url',
      },
      firstPromptContext: { task: { id: 't1', title: 'T' } },
      turnQueue: new TurnQueue<QueuedTaskEvent>(),
      runtimeType: 'opencode',
      isResume: true,
      runtimeSessionId: 'old-opencode-id',
      db: {} as never,
    })

    expect(mocks.getRuntime).not.toHaveBeenCalled()
    expect(mocks.createRuntimeWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeType: 'opencode',
        runtimeSessionId: 'old-opencode-id',
        scope,
      }),
    )
    expect(mocks.updateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-opencode',
      'opencode-worker-native',
    )
  })

  it('routes Goose through the managed Worker handle without loading a local Goose runtime', async () => {
    const workerHandle = {
      runtimeSessionId: 'goose-worker-native',
      prompt: vi.fn().mockResolvedValue({ disposition: 'started-turn' }),
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn(),
    }
    const scope = { sessionId: 's-goose', attachPid: vi.fn(), kill: vi.fn(), close: vi.fn() }
    mocks.createScope.mockResolvedValue(scope)
    mocks.createRuntimeWorkerSession.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: '/sessions/s-goose.sqlite',
      activate: vi.fn(),
      abort: vi.fn(),
    })

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s-goose')
    registry.attachTurnQueue('s-goose', [])
    await createRuntimeSession({
      registry,
      sessionId: 's-goose',
      agentId: 'a1',
      taskId: 't1',
      workdir: '/workdir',
      context: undefined,
      providerEnv: {
        ANTHROPIC_AUTH_TOKEN: 'sk-test',
        ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      },
      firstPromptContext: { task: { id: 't1', title: 'T' } },
      turnQueue: new TurnQueue<QueuedTaskEvent>(),
      runtimeType: 'goose',
      isResume: true,
      runtimeSessionId: 'old-goose-id',
      db: {} as never,
    })

    // Goose must NOT go through RuntimeManager — it's a managed Worker
    expect(mocks.getRuntime).not.toHaveBeenCalled()
    expect(mocks.createRuntimeWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeType: 'goose',
        runtimeSessionId: 'old-goose-id',
        scope,
      }),
    )
    expect(mocks.updateRuntimeSessionId).toHaveBeenCalledWith(
      expect.anything(),
      's-goose',
      'goose-worker-native',
    )
  })

  it('shuts down a started Pi Worker when daemon projection setup fails', async () => {
    const workerHandle = {
      runtimeSessionId: 'pi-worker-native',
      prompt: vi.fn(),
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: vi.fn(),
    }
    const abort = vi.fn().mockResolvedValue(undefined)
    const scope = {
      sessionId: 's-pi',
      attachPid: vi.fn(),
      kill: vi.fn(),
      close: vi.fn(),
    }
    mocks.createScope.mockResolvedValue(scope)
    mocks.createRuntimeWorkerSession.mockResolvedValue({
      handle: workerHandle,
      messageStorePath: '/sessions/s-pi.sqlite',
      activate: vi.fn(),
      abort,
    })

    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s-pi')
    registry.attachTurnQueue('s-pi', [])
    vi.spyOn(registry, 'openWorkerSession').mockImplementation(() => {
      throw new Error('readonly projection failed')
    })

    await expect(
      createRuntimeSession({
        registry,
        sessionId: 's-pi',
        agentId: 'a1',
        taskId: 't1',
        workdir: '/workdir',
        context: undefined,
        providerEnv: { OPENAI_API_KEY: 'key', OPENAI_MODEL: 'model', OPENAI_BASE_URL: 'url' },
        firstPromptContext: { task: { id: 't1', title: 'T' } },
        turnQueue: new TurnQueue<QueuedTaskEvent>(),
        runtimeType: 'pi',
        isResume: false,
        runtimeSessionId: undefined,
        db: {} as never,
      }),
    ).rejects.toThrow('readonly projection failed')
    expect(abort).toHaveBeenCalledOnce()
  })

  it('does not create a resource scope for an unregistered local runtime', async () => {
    mocks.getRuntime.mockReturnValue(undefined)

    await expect(
      createRuntimeSession({
        registry: new SessionRegistry({ idleTimeoutMs: 0 }),
        sessionId: 's-missing',
        agentId: 'a1',
        taskId: 't1',
        workdir: '/workdir',
        context: undefined,
        providerEnv: {},
        firstPromptContext: { task: { id: 't1', title: 'T' } },
        turnQueue: new TurnQueue<QueuedTaskEvent>(),
        runtimeType: 'missing',
        isResume: false,
        runtimeSessionId: undefined,
        db: {} as never,
      }),
    ).rejects.toThrow('not registered')
    expect(mocks.createScope).not.toHaveBeenCalled()
  })
})

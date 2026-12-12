import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../src/session/registry'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

function configuredComputer() {
  return { computerId: 859458, serverUrl: 'https://server.example' }
}

function validContext(dir: string) {
  return {
    session: { id: 335153, taskId: 1013, agentId: 603396, computerId: 859458 },
    agent: {
      id: 603396,
      computerId: 859458,
      name: 'Agent',
      description: '',
      providerId: 462068,
      runtimeType: 'claude',
      builtinModel: '',
      modelId: 'test-model',
      modelApi: 'anthropic.messages',
      reasoningEffort: null,
      order: null,
      createdAt: 1,
      updatedAt: 2,
    },
    task: {
      id: 1013,
      repoId: 323794,
      teamId: 1,
      teamName: '测试团队',
      title: 'Task',
      description: '',
      status: 'open',
      agentIds: [603396],
      pausedAgentIds: [],
      executorAgentId: 603396,
      reviewerAgentId: null,
      lastEventId: 0,
      relatedIds: [],
      createdAt: 1,
      updatedAt: 2,
      closedAt: null,
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      lastTriggeredAt: null,
      recurringAgentIds: [],
      nextRunAt: null,
      workflowStage: 'developing',
      privilegedMode: false,
      credentialIds: [138918],
      referencedRepoIds: [],
      autoFollowUpEnabled: false,
      autoFollowUpLastActivityAt: null,
    },
    repo: {
      id: 323794,
      name: 'Repo',
      repoType: 'local_path',
      computerId: 859458,
      gitUrl: null,
      branch: null,
      localPath: dir,
      description: null,
      subdirectory: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: 1,
      updatedAt: 2,
    },
    referencedRepos: [],
    agentMemory: '',
  }
}

function strictCompositionFetch(context: ReturnType<typeof validContext>) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    const body = path.endsWith('executionContext/get')
      ? context
      : path.endsWith('credential/materialize')
        ? {
            credentialId: 138918,
            name: 'Fixture credential',
            instructions: '',
            envKeys: ['TOKEN'],
            envText: 'TOKEN=value',
            files: [],
          }
        : path.endsWith('provider/materialize')
          ? {
              providerId: 462068,
              apiKey: 'value',
              baseUrl: 'https://api.example.test',
              modelId: 'test-model',
              modelApi: 'anthropic.messages',
              reasoningEffort: null,
            }
          : { status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

describe('Session composition restart boundary', () => {
  it('does not contact Server or open a Worker merely because a durable hint exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-restart-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    let database = await import('../../src/db/database')
    let checkpoints = await import('../../src/db/session-checkpoints')
    let composition = await import('../../src/session-manager/session-composition')
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    database.closeDatabase()

    vi.resetModules()
    database = await import('../../src/db/database')
    checkpoints = await import('../../src/db/session-checkpoints')
    composition = await import('../../src/session-manager/session-composition')
    const createWorker = vi.fn()
    const restartedDb = database.getDatabase()
    const built = composition.createSessionComposition({
      db: restartedDb,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: () => ({
        computerId: 859458,
        serverUrl: 'https://server.invalid',
      }),
      materialize: vi.fn(),
      createWorker,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetch).not.toHaveBeenCalled()
    expect(createWorker).not.toHaveBeenCalled()
    expect(built.manager.status([335153]).sessions[0]).toEqual({
      sessionId: 335153,
      runtimePresent: false,
      lastStatus: 'not_running',
      checkpoint: {
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
        lastConsumedEventId: 12,
        sessionCreatedAt: null,
      },
    })
    expect(checkpoints.getSessionCheckpoint(restartedDb, 335153)).toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      sessionCreatedAt: null,
    })
    database.closeDatabase()
  })
  it('resumes the immutable Runtime identity when the observation store is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-fresh-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBe('runtime-1')
      const storePath = join(dir, 'resumed-with-new-observation-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: { runtimeSessionId: 'runtime-1', close: vi.fn(async () => undefined) },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: () => ({
        computerId: 859458,
        serverUrl: 'https://server.example',
      }),
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    expect(createWorker).toHaveBeenCalledOnce()
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      sessionCreatedAt: null,
    })
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'idle',
    })
    database.closeDatabase()
  })
  it('passes a durable Runtime identity to the Worker when its observation store exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-resume-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { sessionStorePath } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    const storePath = sessionStorePath(1013, 335153)
    await mkdir(dirname(storePath), { recursive: true })
    await writeFile(storePath, '')
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBe('runtime-1')
      const storePath = join(dir, 'resumed.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: { runtimeSessionId: 'runtime-1', close: vi.fn(async () => undefined) },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    expect(createWorker).toHaveBeenCalledOnce()
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      sessionCreatedAt: null,
    })
    database.closeDatabase()
  })

  it('delivers the previous generation circuit-breaker notice as a synthetic prompt on re-ensure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-notice-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))

    const notice = '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。'
    const prompt = vi.fn(async () => ({ disposition: 'accepted' as const }))
    const createWorker = vi.fn(async () => {
      // 上一代因资源熔断结束：store 末尾留下带 notice 的终态
      const storePath = join(dir, 'previous-generation.sqlite')
      const writer = new SessionMessageWriter(335153, storePath)
      writer.append(
        {
          runtimeType: 'claude',
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify({
            type: 'SessionTerminated',
            reason: 'dead',
            code: 'RUNTIME_WORKER_CLOSE_FAILED',
            message: 'runtime close failed',
            notice,
          }),
        },
        [
          {
            runtimeType: 'claude',
            kind: 'normalized',
            contentType: 'SessionTerminated',
            refSeq: null,
            content: JSON.stringify({
              reason: 'dead',
              code: 'RUNTIME_WORKER_CLOSE_FAILED',
              message: 'runtime close failed',
              notice,
            }),
          },
        ],
      )
      writer.close()
      return {
        handle: { runtimeSessionId: 'runtime-1', prompt, close: vi.fn(async () => undefined) },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)

    await vi.waitFor(() => expect(prompt).toHaveBeenCalled())
    expect(prompt.mock.calls[0][0].text).toContain(notice)
    database.closeDatabase()
  })

  it('force recovery opens the same session and injects the resource-kill notice without a new event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-force-recovery-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))

    const storePath = join(dir, 'recovery-generation.sqlite')
    const notice = '⚠️ 系统提醒：你的会话因「CPU 持续满载」被资源熔断终止。'
    const writer = new SessionMessageWriter(335153, storePath)
    writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: 'SessionTerminated',
          reason: 'closed',
          closeInfo: { closeCause: 'resource_killed', status: 'turn-running' },
          notice,
        }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'SessionTerminated',
          refSeq: null,
          content: JSON.stringify({
            reason: 'closed',
            closeCause: 'resource_killed',
            notice,
          }),
        },
      ],
    )
    writer.close()

    const prompt = vi.fn(async () => ({ disposition: 'accepted' as const }))
    const createWorker = vi.fn(async () => ({
      handle: { runtimeSessionId: 'runtime-1', prompt, close: vi.fn(async () => undefined) },
      messageStorePath: storePath,
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }))
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure(
      { sessionId: 335153, taskId: 1013, agentId: 603396, recovery: true },
      { force: true },
    )
    await built.manager.waitForBackground(335153)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled())
    expect(prompt.mock.calls[0][0].text).toContain(notice)
    database.closeDatabase()
  })

  it('injects the restart continuation prompt when the previous generation was interrupted in flight', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-continuation-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { sessionStorePath } = await import('../../src/services/task-paths')
    const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
    const { RESTART_CONTINUATION_PROMPT } = await import('../../src/session/restart-continuation')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))

    // 上一代被 daemon 停机中断：TurnEnded(interrupted) + daemon_shutdown 且 closeInfo.status=turn-running。
    const storePath = sessionStorePath(1013, 335153)
    await mkdir(dirname(storePath), { recursive: true })
    const writer = new SessionMessageWriter(335153, storePath)
    for (const fact of [
      { type: 'TurnStarted', turnId: 1 },
      { type: 'InputConsumed', inputId: 'evt:12' },
      { type: 'TurnEnded', outcome: 'completed', turnId: 1, interrupted: true },
      {
        type: 'SessionTerminated',
        reason: 'closed',
        closeInfo: { closeCause: 'daemon_shutdown', status: 'turn-running' },
      },
    ])
      writer.append(
        {
          runtimeType: 'claude',
          kind: 'raw',
          contentType: 'control_fact',
          refSeq: null,
          content: JSON.stringify(fact),
        },
        [],
      )
    writer.close()

    const prompt = vi.fn(async () => ({ disposition: 'accepted' as const }))
    const createWorker = vi.fn(async () => ({
      handle: { runtimeSessionId: 'runtime-1', prompt, close: vi.fn(async () => undefined) },
      messageStorePath: storePath,
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }))
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled())
    expect(prompt.mock.calls[0][0].text).toContain(RESTART_CONTINUATION_PROMPT)
    database.closeDatabase()
  })

  it('resets the stale checkpoint when the immutable ownership differs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-binding-conflict-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { sessionStorePath } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 999999,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    const storePath = sessionStorePath(1013, 335153)
    await mkdir(dirname(storePath), { recursive: true })
    await writeFile(storePath, '')
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const createWorker = vi.fn(async () => {
      const workerStore = join(dir, 'ownership-reset-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, workerStore).close()
      return {
        handle: { runtimeSessionId: 'runtime-new', close: vi.fn(async () => undefined) },
        messageStorePath: workerStore,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)

    // 归属不同 = 另一个会话：旧库让位、断点按本次请求重建，随后正常启动。
    expect(createWorker).toHaveBeenCalledOnce()
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'idle',
    })
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toMatchObject({
      agentId: 603396,
      runtimeSessionId: 'runtime-new',
      lastConsumedEventId: 0,
    })
    expect(existsSync(storePath)).toBe(false)
    database.closeDatabase()
  })

  it('preserves the immutable binding when the Runtime reports resume-invalid', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-resume-invalid-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { RuntimeWorkerResumeInvalidError } = await import(
      '../../src/runtime/worker/worker-protocol'
    )
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBe('runtime-1')
      throw new RuntimeWorkerResumeInvalidError('not_found', 'native session expired')
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)

    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      checkpoint: {
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
      },
    })
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toMatchObject({
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
    })
    database.closeDatabase()
  })
})

/** 模拟 worker 落一条 InputConsumed 事实并通知 daemon 投影（driver 据此提交水位）。 */
async function emitInputConsumed(
  registry: { projectWorkerMessages(sessionId: number, committedThrough: number): void },
  sessionId: number,
  storePath: string,
  inputId: string,
  runtimeType = 'pi',
): Promise<void> {
  const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
  const writer = new SessionMessageWriter(sessionId, storePath)
  try {
    const result = writer.append(
      {
        runtimeType,
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'InputConsumed', inputId }),
      },
      [],
    )
    registry.projectWorkerMessages(sessionId, result.committedThrough)
  } finally {
    writer.close()
  }
}

describe('Session composition accepted checkpoint boundary', () => {
  async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('condition timed out')
  }

  function catchUpFetch(
    context: ReturnType<typeof validContext>,
    requestedAfter: number[],
    options: {
      eventContent?: (id: number) => string
      contextAt?: (callIndex: number) => ReturnType<typeof validContext>
      /** 按 catch-up 页序号返回该页下发的在岗 Agent；默认只有当前 Agent。 */
      agentIdsAt?: (pageIndex: number) => number[]
    } = {},
  ) {
    let liveArrived = false
    let contextCalls = 0
    let pageCalls = 0
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      let body: unknown
      if (path.endsWith('executionContext/get'))
        body = options.contextAt ? options.contextAt(contextCalls++) : context
      else if (path.endsWith('credential/materialize'))
        body = {
          credentialId: 138918,
          name: 'Fixture credential',
          instructions: '',
          envKeys: ['TOKEN'],
          envText: 'TOKEN=value',
          files: [],
        }
      else if (path.endsWith('provider/materialize'))
        body = {
          providerId: 462068,
          apiKey: 'value',
          baseUrl: 'https://api.example.test',
          modelId: 'test-model',
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        }
      else if (path.endsWith('taskEventsCatchUp')) {
        const request = JSON.parse(String(init?.body)) as { afterEventId: number }
        requestedAfter.push(request.afterEventId)
        const agentIds = options.agentIdsAt ? options.agentIdsAt(pageCalls++) : [603396]
        const event = (id: number) => ({
          id,
          taskId: 1013,
          type: 'comment',
          authorId: null,
          authorType: 'user',
          authorTaskId: null,
          createdAt: id,
          content: options.eventContent ? options.eventContent(id) : `event-${id}`,
        })
        // event-1 是 opening history；event-2 在 opening 读到空页之后才到达（live）
        if (request.afterEventId === 0)
          body = {
            agentIds,
            items: [event(1)],
            readThroughEventId: 1,
            hasMore: false,
          }
        else if (request.afterEventId === 1 && !liveArrived) {
          liveArrived = true
          body = { agentIds, items: [], readThroughEventId: 1, hasMore: false }
        } else if (request.afterEventId === 1)
          body = {
            agentIds,
            items: [event(2)],
            readThroughEventId: 2,
            hasMore: false,
          }
        else
          body = {
            agentIds,
            items: [],
            readThroughEventId: request.afterEventId,
            hasMore: false,
          }
      } else throw new Error(`unexpected Server endpoint ${path}`)
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
  }

  it('advances SQLite only after accepted, then releases the ledger and catches up again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-accepted-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    const requestedAfter: number[] = []
    vi.stubGlobal('fetch', catchUpFetch(validContext(dir), requestedAfter))
    const prompts: string[] = []
    const createWorker = vi.fn(async () => {
      const storePath = join(dir, 'accepted-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: 'runtime-accepted',
          prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
            prompts.push(text)
            if (inputId) await emitInputConsumed(registry, 335153, storePath, inputId)
            return { disposition: 'accepted' as const }
          }),
          interrupt: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const built = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[1]).toContain('event-2')
    expect(requestedAfter).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId).toBe(2)
    // 该 mock 只提供 daemon 侧 handle：没有 worker 进程落 TurnStarted 事实，
    // 因此状态保持 idle（状态完全由 Runtime 的 turn 事实驱动，见任务 43414）。
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'idle',
    })
    database.closeDatabase()
  })

  it('catch-up 页刷新在岗成员后，广播的 mention-targets 跟随实时名单', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-mention-targets-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    const requestedAfter: number[] = []
    vi.stubGlobal(
      'fetch',
      catchUpFetch(validContext(dir), requestedAfter, {
        // event-1 的 opening 轮只有当前 Agent；event-2 到达时任务已加入第二名 Agent
        agentIdsAt: (pageIndex) => (pageIndex >= 2 ? [603396, 657382] : [603396]),
      }),
    )
    const prompts: string[] = []
    const createWorker = vi.fn(async () => {
      const storePath = join(dir, 'mention-targets-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: 'runtime-mention-targets',
          prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
            prompts.push(text)
            if (inputId) await emitInputConsumed(registry, 335153, storePath, inputId)
            return { disposition: 'accepted' as const }
          }),
          interrupt: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const built = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[1]).toContain('event-2')
    // 中途加入第二名 Agent 后：投递标注改按 catch-up 页下发的实时名单，
    // 不再使用会话启动时「只有自己」的快照。
    expect(prompts[1]).toContain(
      '<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>',
    )
    database.closeDatabase()
  })

  it('refreshes a referenced-repo node without cloning when an event mention arrives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-refresh-format-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { taskReferencedRepoDir } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()

    const referencedRepo = (id: number) => ({
      id,
      name: `repo-${id}`,
      repoType: 'git',
      computerId: null,
      gitUrl: `https://example.test/repo-${id}.git`,
      branch: 'main',
      localPath: null,
      description: null,
      subdirectory: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: 1,
      updatedAt: 2,
    })
    const initial = validContext(dir)
    const refreshed = {
      ...initial,
      task: { ...initial.task, referencedRepoIds: [555] },
      referencedRepos: [referencedRepo(555)],
    } as ReturnType<typeof validContext>

    // live 事件 2 到达前 executionContext 是初始上下文；到达后（触发刷新）
    // 返回新增了库 555 的上下文。
    let refreshedAfterMention = false
    vi.stubGlobal(
      'fetch',
      catchUpFetch(initial, [], {
        eventContent: (id) => {
          if (id === 2) refreshedAfterMention = true
          return id === 2 ? '[X](mention://repo/555)' : `event-${id}`
        },
        contextAt: () => (refreshedAfterMention ? refreshed : initial),
      }),
    )
    const prompts: string[] = []
    const storePath = join(dir, 'refresh-format-store.sqlite')
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const createWorker = vi.fn(async () => {
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: 'runtime-refresh-format',
          prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
            prompts.push(text)
            if (inputId) await emitInputConsumed(registry, 335153, storePath, inputId)
            return { disposition: 'accepted' as const }
          }),
          interrupt: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    // 刷新只格式化提示节点，不做克隆：任务级引用库目录不应出现。
    expect(existsSync(taskReferencedRepoDir(1013, 555))).toBe(false)
    // 事件提到库后，其按需节点出现在投递中（不再给不存在的 <path>）。
    const mentioned = prompts.filter((text) => text.includes('<referenced-repo id="555">'))
    expect(mentioned.length).toBeGreaterThan(0)
    expect(mentioned.some((text) => text.includes('beecodeai repo use --id 555'))).toBe(true)
    database.closeDatabase()
  }, 20_000)

  it('replays from the durable cursor after an accepted-to-commit failure and fresh Daemon composition', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-commit-failure-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    db.$client.exec(
      `CREATE TRIGGER reject_event_checkpoint BEFORE UPDATE OF lastConsumedEventId ON sessionCheckpoints WHEN NEW.lastConsumedEventId > OLD.lastConsumedEventId BEGIN SELECT RAISE(ABORT, 'CHECKPOINT_CANARY'); END`,
    )
    const requestedAfter: number[] = []
    vi.stubGlobal('fetch', catchUpFetch(validContext(dir), requestedAfter))
    const prompts: string[] = []
    const runtimeClose = vi.fn(async () => undefined)
    let activeRegistry: SessionRegistry | undefined
    const createWorker = vi.fn(async () => {
      const storePath = join(dir, 'failed-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: 'runtime-failed',
          prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
            prompts.push(text)
            if (inputId) await emitInputConsumed(activeRegistry!, 335153, storePath, inputId)
            return { disposition: 'accepted' as const }
          }),
          interrupt: vi.fn(async () => undefined),
          close: runtimeClose,
        },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    activeRegistry = registry
    const materialize = vi.fn()
    const built = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize,
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    await waitFor(() => built.manager.status([335153]).sessions[0]?.lastStatus === 'failed')

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[0]).not.toContain('event-2')
    expect(checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId).toBe(0)
    expect(runtimeClose).toHaveBeenCalled()
    expect(registry.get(335153)).toBeUndefined()
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
    expect(requestedAfter).toEqual(expect.arrayContaining([0, 1]))
    expect(requestedAfter).not.toContain(2)
    const fetchCountAfterFailure = requestedAfter.length
    const materializeCountAfterFailure = materialize.mock.calls.length
    expect(() => built.manager.eventsAvailable(335153)).toThrow('会话 335153 不存在或不可用')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requestedAfter).toHaveLength(fetchCountAfterFailure)
    expect(materialize).toHaveBeenCalledTimes(materializeCountAfterFailure)
    expect(prompts).toHaveLength(1)

    // The accepted prompt was not durably committed. A fresh Daemon composition must therefore
    // start from cursor 0 and may deliver the same Event again (the allowed at-least-once window).
    db.$client.exec('DROP TRIGGER reject_event_checkpoint')
    const restartedRegistry = new SessionRegistry({ idleTimeoutMs: 0 })
    activeRegistry = restartedRegistry
    const restarted = createSessionComposition({
      db,
      registry: restartedRegistry,
      getComputerConfig: configuredComputer,
      materialize,
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await restarted.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await restarted.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    expect(requestedAfter.slice(fetchCountAfterFailure)).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(prompts.filter((prompt) => prompt.includes('event-1'))).toHaveLength(2)
    expect(prompts.filter((prompt) => prompt.includes('event-2'))).toHaveLength(1)
    expect(checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId).toBe(2)
    database.closeDatabase()
  })

  it('fails closed on dropped admission and replays all Events from the durable cursor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-dropped-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    const requestedAfter: number[] = []
    vi.stubGlobal('fetch', catchUpFetch(validContext(dir), requestedAfter))
    const prompts: string[] = []
    let workerCount = 0
    let activeRegistry: SessionRegistry | undefined
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      workerCount += 1
      const droppedWorker = workerCount === 1
      const storePath = join(dir, `dropped-store-${workerCount}.sqlite`)
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: options.runtimeSessionId ?? 'runtime-dropped-1',
          prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
            prompts.push(text)
            if (droppedWorker) {
              return { disposition: 'dropped' as const, reason: 'runtime closing' }
            }
            if (inputId) await emitInputConsumed(activeRegistry!, 335153, storePath, inputId)
            return { disposition: 'accepted' as const }
          }),
          interrupt: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    activeRegistry = registry
    const first = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await first.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await first.manager.waitForBackground(335153)
    await waitFor(() => first.manager.status([335153]).sessions[0]?.lastStatus === 'failed')

    expect(checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId).toBe(0)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[0]).not.toContain('event-2')
    const fetchCountAfterDrop = requestedAfter.length
    expect(() => first.manager.eventsAvailable(335153)).toThrow('会话 335153 不存在或不可用')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requestedAfter).toHaveLength(fetchCountAfterDrop)

    const restartedRegistry = new SessionRegistry({ idleTimeoutMs: 0 })
    activeRegistry = restartedRegistry
    const restarted = createSessionComposition({
      db,
      registry: restartedRegistry,
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await restarted.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await restarted.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    expect(requestedAfter.slice(fetchCountAfterDrop)).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(createWorker.mock.calls[1]?.[0].runtimeSessionId).toBe('runtime-dropped-1')
    expect(prompts.filter((prompt) => prompt.includes('event-1'))).toHaveLength(2)
    expect(prompts.filter((prompt) => prompt.includes('event-2'))).toHaveLength(1)
    database.closeDatabase()
  })

  it('materializes a credential on demand and returns its paths on repeat', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-use-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const materialize = vi.fn(async () => undefined)
    const createWorker = vi.fn(async () => {
      const storePath = join(dir, 'store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: { runtimeSessionId: 'runtime-use', close: vi.fn(async () => undefined) },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize,
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)

    const first = await built.manager.credentialUse(335153, 138918)
    expect(first).toEqual({
      credentialId: 138918,
      name: 'Fixture credential',
      instructions: '',
      envKeys: ['TOKEN'],
      envFile: join(
        dir,
        'data',
        'tasks',
        '1013',
        'agents',
        '603396',
        'credentials',
        '138918',
        'credential.env',
      ),
      files: [],
    })
    expect(materialize).toHaveBeenCalledTimes(1)

    // 重复 use：仍向 Server 取最新并原子重写，返回同一路径。
    const second = await built.manager.credentialUse(335153, 138918)
    expect(second).toEqual(first)
    expect(materialize).toHaveBeenCalledTimes(2)

    // 会话未运行 → SessionNotFound。
    await expect(built.manager.credentialUse(999, 138918)).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
    database.closeDatabase()
  })

  it('resets stale local data when the Server reports a different session identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-identity-mismatch-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { sessionStorePath } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-old',
      sessionCreatedAt: 1700,
    })
    checkpoints.advanceConsumedEventId(db, 335153, 39)
    const storePath = sessionStorePath(1013, 335153)
    await mkdir(dirname(storePath), { recursive: true })
    await writeFile(storePath, 'old-messages')

    const fetch = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      const body = path.endsWith('executionContext/get')
        ? validContext(dir)
        : path.endsWith('taskEventsCatchUp')
          ? { agentIds: [603396], items: [], readThroughEventId: 3, watermark: 3, hasMore: false }
          : path.endsWith('credential/materialize')
            ? {
                credentialId: 138918,
                name: 'Fixture credential',
                instructions: '',
                envKeys: ['TOKEN'],
                envText: 'TOKEN=value',
                files: [],
              }
            : path.endsWith('provider/materialize')
              ? {
                  providerId: 462068,
                  apiKey: 'value',
                  baseUrl: 'https://api.example.test',
                  modelId: 'test-model',
                  modelApi: 'anthropic.messages',
                  reasoningEffort: null,
                }
              : { status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetch)
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBeUndefined()
      const workerStore = join(dir, 'fresh-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, workerStore).close()
      return {
        handle: { runtimeSessionId: 'runtime-new', close: vi.fn(async () => undefined) },
        messageStorePath: workerStore,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: () => ({ computerId: 859458, serverUrl: 'https://server.example' }),
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    const ensured = await built.manager.ensure({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      createdAt: 1800,
    })
    expect(ensured).toMatchObject({ status: 'accepted', disposition: 'started' })
    await built.manager.waitForBackground(335153)

    expect(existsSync(storePath)).toBe(false)
    expect(existsSync(storePath.replace(/\.sqlite$/, '.stale-1700.sqlite'))).toBe(true)
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toMatchObject({
      sessionCreatedAt: 1800,
      runtimeSessionId: 'runtime-new',
      lastConsumedEventId: 0,
    })
    expect(createWorker).toHaveBeenCalledOnce()
    database.closeDatabase()
  })

  it('only lowers the cursor and starts the same session instead of resetting local data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-cursor-ahead-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { sessionStorePath } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.bindSessionCheckpoint(db, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      sessionCreatedAt: 1700,
    })
    checkpoints.advanceConsumedEventId(db, 335153, 39)
    const storePath = sessionStorePath(1013, 335153)
    const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
    new SessionMessageWriter(335153, storePath).close()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname
        const body = path.endsWith('executionContext/get')
          ? validContext(dir)
          : path.endsWith('taskEventsCatchUp')
            ? {
                agentIds: [603396],
                items: [],
                readThroughEventId: 20,
                watermark: 20,
                hasMore: false,
              }
            : path.endsWith('credential/materialize')
              ? {
                  credentialId: 138918,
                  name: 'Fixture credential',
                  instructions: '',
                  envKeys: ['TOKEN'],
                  envText: 'TOKEN=value',
                  files: [],
                }
              : path.endsWith('provider/materialize')
                ? {
                    providerId: 462068,
                    apiKey: 'value',
                    baseUrl: 'https://api.example.test',
                    modelId: 'test-model',
                    modelApi: 'anthropic.messages',
                    reasoningEffort: null,
                  }
                : { status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      // 同一会话：保留既有引擎绑定，把旧会话继续跑起来。
      expect(options.runtimeSessionId).toBe('runtime-1')
      return {
        handle: { runtimeSessionId: 'runtime-new', close: vi.fn(async () => undefined) },
        messageStorePath: storePath,
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }
    })
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: () => ({ computerId: 859458, serverUrl: 'https://server.example' }),
      materialize: vi.fn(),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    const ensured = await built.manager.ensure({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      createdAt: 1700,
    })
    expect(ensured).toMatchObject({ status: 'accepted', disposition: 'started' })
    await built.manager.waitForBackground(335153)
    // 只下调游标：引擎绑定不作废（同一会话继续用原 runtime），身份也不变。
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toMatchObject({
      lastConsumedEventId: 20,
      runtimeSessionId: 'runtime-1',
      sessionCreatedAt: 1700,
    })
    // 下调只改游标：消息库留在规范路径，没有 .stale-* 让位。
    expect(existsSync(storePath)).toBe(true)
    expect(existsSync(storePath.replace(/\.sqlite$/, '.stale-1700.sqlite'))).toBe(false)
    expect(createWorker).toHaveBeenCalledOnce()
    database.closeDatabase()
  })
})

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
      order: null,
      createdAt: 1,
      updatedAt: 2,
    },
    task: {
      id: 1013,
      repoId: 323794,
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
    memories: [],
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
          ? { providerId: 462068, env: { MODEL_TOKEN: 'value' } }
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
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    checkpoints.setRuntimeSessionId(db, 335153, 'runtime-1')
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
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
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
    })
    expect(checkpoints.getSessionCheckpoint(restartedDb, 335153)).toEqual({
      sessionId: 335153,
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
    })
    database.closeDatabase()
  })
  it('atomically resets a missing continuation asset before opening fresh', async () => {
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
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    checkpoints.setRuntimeSessionId(db, 335153, 'stale-runtime')
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    const requests: string[] = []
    const context = {
      session: { id: 335153, taskId: 1013, agentId: 603396, computerId: 859458 },
      agent: {
        id: 603396,
        computerId: 859458,
        name: 'Agent',
        description: '',
        providerId: 462068,
        runtimeType: 'claude',
        builtinModel: '',
        order: null,
        createdAt: 1,
        updatedAt: 2,
      },
      task: {
        id: 1013,
        repoId: 323794,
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
      memories: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname
        requests.push(path)
        const body = path.endsWith('executionContext/get')
          ? context
          : path.endsWith('credential/materialize')
            ? {
                credentialId: 138918,
                name: 'Fixture credential',
                instructions: '',
                envKeys: ['TOKEN'],
                envText: 'TOKEN=CANARY',
                files: [],
              }
            : path.endsWith('provider/materialize')
              ? { providerId: 462068, env: { MODEL_TOKEN: 'CANARY' } }
              : { status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    const runtimeClose = vi.fn(async () => undefined)
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBeUndefined()
      const storePath = join(dir, 'fresh.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: { runtimeSessionId: 'fresh-runtime', close: runtimeClose },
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
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    expect(createWorker).toHaveBeenCalledOnce()
    expect(requests).toEqual(
      expect.arrayContaining([
        '/api/daemon/executionContext/get',
        '/api/daemon/credential/materialize',
        '/api/daemon/provider/materialize',
      ]),
    )
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      runtimeSessionId: 'fresh-runtime',
      lastConsumedEventId: 0,
    })
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'idle',
    })
    database.closeDatabase()
  })
  it('passes a durable hint to the Worker only when its message-store asset exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-resume-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const database = await import('../../src/db/database')
    const checkpoints = await import('../../src/db/session-checkpoints')
    const { taskSessionsDir } = await import('../../src/services/task-paths')
    const { createSessionComposition } = await import(
      '../../src/session-manager/session-composition'
    )
    const db = database.getDatabase()
    checkpoints.getOrCreateSessionCheckpoint(db, 335153)
    checkpoints.setRuntimeSessionId(db, 335153, 'runtime-1')
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    const sessionsDir = taskSessionsDir(1013)
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(join(sessionsDir, '335153.sqlite'), '')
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
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    expect(createWorker).toHaveBeenCalledOnce()
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
    })
    database.closeDatabase()
  })

  it('fails preparation without opening a Worker when the fresh reset transaction fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-composition-reset-failure-'))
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
    checkpoints.setRuntimeSessionId(db, 335153, 'stale-runtime')
    checkpoints.advanceConsumedEventId(db, 335153, 12)
    db.run(
      `CREATE TRIGGER reject_fresh_reset BEFORE UPDATE OF runtimeSessionId ON sessionCheckpoints WHEN NEW.runtimeSessionId IS NULL BEGIN SELECT RAISE(ABORT, 'RESET_CANARY'); END`,
    )
    const fetch = strictCompositionFetch(validContext(dir))
    vi.stubGlobal('fetch', fetch)
    const createWorker = vi.fn()
    const materialize = vi.fn()
    const rollback = vi.fn(async () => undefined)
    const built = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize,
      rollback,
      credentialRoot: join(dir, 'credentials'),
      createWorker,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await built.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await built.manager.waitForBackground(335153)
    expect(
      fetch.mock.calls.filter(([input]) =>
        /execution-context|get|credential\/materialize|provider\/materialize/.test(String(input)),
      ),
    ).toEqual([])
    expect(materialize).not.toHaveBeenCalled()
    expect(createWorker).not.toHaveBeenCalled()
    expect(rollback).not.toHaveBeenCalled()
    expect(checkpoints.getSessionCheckpoint(db, 335153)).toEqual({
      sessionId: 335153,
      runtimeSessionId: 'stale-runtime',
      lastConsumedEventId: 12,
    })
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'prepare_failed',
    })
    database.closeDatabase()
  })
})

describe('Session composition accepted checkpoint boundary', () => {
  async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await check()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('condition timed out')
  }

  function catchUpFetch(context: ReturnType<typeof validContext>, requestedAfter: number[]) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      let body: unknown
      if (path.endsWith('executionContext/get')) body = context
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
        body = { providerId: 462068, env: { MODEL_TOKEN: 'value' } }
      else if (path.endsWith('taskEventsCatchUp')) {
        const request = JSON.parse(String(init?.body)) as { afterEventId: number }
        requestedAfter.push(request.afterEventId)
        const event = (id: number) => ({
          id,
          taskId: 1013,
          type: 'comment',
          authorId: null,
          authorType: 'human',
          authorTaskId: null,
          createdAt: id,
          content: `event-${id}`,
        })
        body =
          request.afterEventId === 0
            ? { agentIds: [603396], items: [event(1)], readThroughEventId: 1, hasMore: false }
            : request.afterEventId === 1
              ? { agentIds: [603396], items: [event(2)], readThroughEventId: 2, hasMore: false }
              : {
                  agentIds: [603396],
                  items: [],
                  readThroughEventId: request.afterEventId,
                  hasMore: false,
                }
      } else if (path.endsWith('session/statusChanged')) {
        const request = JSON.parse(String(init?.body)) as {
          sessionId: string
          status: string
        }
        body = {
          status: 'acknowledged',
          sessionId: request.sessionId,
          observedStatus: request.status,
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
          prompt: vi.fn(async ({ text }: { text: string }) => {
            prompts.push(text)
            return { disposition: 'started-turn' as const }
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
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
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
    expect(built.manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'turn_running',
    })
    database.closeDatabase()
  })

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
    const createWorker = vi.fn(async () => {
      const storePath = join(dir, 'failed-store.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: 'runtime-failed',
          prompt: vi.fn(async ({ text }: { text: string }) => {
            prompts.push(text)
            return { disposition: 'started-turn' as const }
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
    const materialize = vi.fn()
    const built = createSessionComposition({
      db,
      registry,
      getComputerConfig: configuredComputer,
      materialize,
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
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
    expect(() => built.manager.eventsAvailable(335153)).toThrow('not available')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requestedAfter).toHaveLength(fetchCountAfterFailure)
    expect(materialize).toHaveBeenCalledTimes(materializeCountAfterFailure)
    expect(prompts).toHaveLength(1)

    // The accepted prompt was not durably committed. A fresh Daemon composition must therefore
    // start from cursor 0 and may deliver the same Event again (the allowed at-least-once window).
    db.$client.exec('DROP TRIGGER reject_event_checkpoint')
    const restartedRegistry = new SessionRegistry({ idleTimeoutMs: 0 })
    const restarted = createSessionComposition({
      db,
      registry: restartedRegistry,
      getComputerConfig: configuredComputer,
      materialize,
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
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
    const createWorker = vi.fn(async () => {
      workerCount += 1
      const droppedWorker = workerCount === 1
      const storePath = join(dir, `dropped-store-${workerCount}.sqlite`)
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter(335153, storePath).close()
      return {
        handle: {
          runtimeSessionId: `runtime-dropped-${workerCount}`,
          prompt: vi.fn(async ({ text }: { text: string }) => {
            prompts.push(text)
            return droppedWorker
              ? { disposition: 'dropped' as const, reason: 'runtime closing' }
              : { disposition: 'started-turn' as const }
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
    const first = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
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
    expect(() => first.manager.eventsAvailable(335153)).toThrow('not available')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(requestedAfter).toHaveLength(fetchCountAfterDrop)

    const restarted = createSessionComposition({
      db,
      registry: new SessionRegistry({ idleTimeoutMs: 0 }),
      getComputerConfig: configuredComputer,
      materialize: vi.fn(),
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })
    await restarted.manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await restarted.manager.waitForBackground(335153)
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 335153)?.lastConsumedEventId === 2)

    expect(requestedAfter.slice(fetchCountAfterDrop)).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(prompts.filter((prompt) => prompt.includes('event-1'))).toHaveLength(2)
    expect(prompts.filter((prompt) => prompt.includes('event-2'))).toHaveLength(1)
    database.closeDatabase()
  })
})

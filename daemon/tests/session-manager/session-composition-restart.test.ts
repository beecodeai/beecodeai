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
  return { computerId: 'c1', serverUrl: 'https://server.example', listenPort: 9628 }
}

function validContext(dir: string) {
  return {
    session: { id: 's1', taskId: 't1', agentId: 'a1', computerId: 'c1' },
    agent: {
      id: 'a1',
      computerId: 'c1',
      displayName: 'Agent',
      description: '',
      providerId: 'p1',
      runtimeType: 'claude',
      builtinModel: '',
      message_delivery_script: null,
      order: null,
      createdAt: 1,
      updatedAt: 2,
    },
    task: {
      id: 't1',
      num: 1,
      repoId: 'r1',
      title: 'Task',
      description: '',
      status: 'open',
      agentIds: ['a1'],
      pausedAgentIds: [],
      executorAgentId: 'a1',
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
      credentialIds: ['cred1'],
      referencedRepoIds: [],
      autoFollowUpEnabled: false,
      autoFollowUpLastActivityAt: null,
    },
    repo: {
      id: 'r1',
      repoType: 'local_path',
      computerId: 'c1',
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
    memories: [],
  }
}

function strictCompositionFetch(context: ReturnType<typeof validContext>) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    const body = path.endsWith('executionContext/get')
      ? context
      : path.endsWith('credential/materialize')
        ? { credentialId: 'cred1', envText: 'TOKEN=value', files: [] }
        : path.endsWith('provider/materialize')
          ? { providerId: 'p1', env: { MODEL_TOKEN: 'value' } }
          : { status: 'acknowledged', sessionId: 's1', observedStatus: 'idle' }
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
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
    checkpoints.setRuntimeSessionId(db, 's1', 'runtime-1')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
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
        computerId: 'c1',
        serverUrl: 'https://server.invalid',
        listenPort: 9628,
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
    expect(built.manager.status(['s1']).sessions[0]).toEqual({
      sessionId: 's1',
      runtimePresent: false,
      lastStatus: 'not_running',
    })
    expect(checkpoints.getSessionCheckpoint(restartedDb, 's1')).toEqual({
      sessionId: 's1',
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
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
    checkpoints.setRuntimeSessionId(db, 's1', 'stale-runtime')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
    const requests: string[] = []
    const context = {
      session: { id: 's1', taskId: 't1', agentId: 'a1', computerId: 'c1' },
      agent: {
        id: 'a1',
        computerId: 'c1',
        displayName: 'Agent',
        description: '',
        providerId: 'p1',
        runtimeType: 'claude',
        builtinModel: '',
        message_delivery_script: null,
        order: null,
        createdAt: 1,
        updatedAt: 2,
      },
      task: {
        id: 't1',
        num: 1,
        repoId: 'r1',
        title: 'Task',
        description: '',
        status: 'open',
        agentIds: ['a1'],
        pausedAgentIds: [],
        executorAgentId: 'a1',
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
        credentialIds: ['cred1'],
        referencedRepoIds: [],
        autoFollowUpEnabled: false,
        autoFollowUpLastActivityAt: null,
      },
      repo: {
        id: 'r1',
        repoType: 'local_path',
        computerId: 'c1',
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
            ? { credentialId: 'cred1', envText: 'TOKEN=CANARY', files: [] }
            : path.endsWith('provider/materialize')
              ? { providerId: 'p1', env: { MODEL_TOKEN: 'CANARY' } }
              : { status: 'acknowledged', sessionId: 's1', observedStatus: 'idle' }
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
      new SessionMessageWriter('s1', storePath).close()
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
        computerId: 'c1',
        serverUrl: 'https://server.example',
        listenPort: 9628,
      }),
      materialize: vi.fn(),
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await built.manager.waitForBackground('s1')
    expect(createWorker).toHaveBeenCalledOnce()
    expect(requests).toEqual(
      expect.arrayContaining([
        '/api/daemon/executionContext/get',
        '/api/daemon/credential/materialize',
        '/api/daemon/provider/materialize',
      ]),
    )
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toEqual({
      sessionId: 's1',
      runtimeSessionId: 'fresh-runtime',
      lastConsumedEventId: 0,
    })
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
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
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
    checkpoints.setRuntimeSessionId(db, 's1', 'runtime-1')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
    const sessionsDir = taskSessionsDir('t1')
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(join(sessionsDir, 's1.sqlite'), '')
    vi.stubGlobal('fetch', strictCompositionFetch(validContext(dir)))
    const createWorker = vi.fn(async (options: { runtimeSessionId?: string }) => {
      expect(options.runtimeSessionId).toBe('runtime-1')
      const storePath = join(dir, 'resumed.sqlite')
      const { SessionMessageWriter } = await import('../../src/session/message-store/sqlite-store')
      new SessionMessageWriter('s1', storePath).close()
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
    await built.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await built.manager.waitForBackground('s1')
    expect(createWorker).toHaveBeenCalledOnce()
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toEqual({
      sessionId: 's1',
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
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
    checkpoints.setRuntimeSessionId(db, 's1', 'stale-runtime')
    checkpoints.advanceConsumedEventId(db, 's1', 12)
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
    await built.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await built.manager.waitForBackground('s1')
    expect(
      fetch.mock.calls.filter(([input]) =>
        /execution-context|get|credential\/materialize|provider\/materialize/.test(String(input)),
      ),
    ).toEqual([])
    expect(materialize).not.toHaveBeenCalled()
    expect(createWorker).not.toHaveBeenCalled()
    expect(rollback).not.toHaveBeenCalled()
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toEqual({
      sessionId: 's1',
      runtimeSessionId: 'stale-runtime',
      lastConsumedEventId: 12,
    })
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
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
        body = { credentialId: 'cred1', envText: 'TOKEN=value', files: [] }
      else if (path.endsWith('provider/materialize'))
        body = { providerId: 'p1', env: { MODEL_TOKEN: 'value' } }
      else if (path.endsWith('taskEventsCatchUp')) {
        const request = JSON.parse(String(init?.body)) as { afterEventId: number }
        requestedAfter.push(request.afterEventId)
        const event = (id: number) => ({
          id,
          taskId: 't1',
          type: 'comment',
          authorId: 'human-1',
          authorType: 'human',
          authorTaskId: null,
          createdAt: id,
          content: `event-${id}`,
        })
        body =
          request.afterEventId === 0
            ? { items: [event(1)], readThroughEventId: 1, hasMore: false }
            : request.afterEventId === 1
              ? { items: [event(2)], readThroughEventId: 2, hasMore: false }
              : {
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
      new SessionMessageWriter('s1', storePath).close()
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

    await built.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await built.manager.waitForBackground('s1')
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId === 2)

    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[1]).toContain('event-2')
    expect(requestedAfter).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId).toBe(2)
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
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
    checkpoints.getOrCreateSessionCheckpoint(db, 's1')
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
      new SessionMessageWriter('s1', storePath).close()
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

    await built.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await built.manager.waitForBackground('s1')
    await waitFor(() => built.manager.status(['s1']).sessions[0]?.lastStatus === 'failed')

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[0]).not.toContain('event-2')
    expect(checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId).toBe(0)
    expect(runtimeClose).toHaveBeenCalled()
    expect(registry.get('s1')).toBeUndefined()
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
    expect(requestedAfter).toEqual(expect.arrayContaining([0, 1]))
    expect(requestedAfter).not.toContain(2)
    const fetchCountAfterFailure = requestedAfter.length
    const materializeCountAfterFailure = materialize.mock.calls.length
    expect(() => built.manager.eventsAvailable('s1')).toThrow('not available')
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
    await restarted.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await restarted.manager.waitForBackground('s1')
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId === 2)

    expect(requestedAfter.slice(fetchCountAfterFailure)).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(prompts.filter((prompt) => prompt.includes('event-1'))).toHaveLength(2)
    expect(prompts.filter((prompt) => prompt.includes('event-2'))).toHaveLength(1)
    expect(checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId).toBe(2)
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
      new SessionMessageWriter('s1', storePath).close()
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

    await first.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await first.manager.waitForBackground('s1')
    await waitFor(() => first.manager.status(['s1']).sessions[0]?.lastStatus === 'failed')

    expect(checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId).toBe(0)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('event-1')
    expect(prompts[0]).not.toContain('event-2')
    const fetchCountAfterDrop = requestedAfter.length
    expect(() => first.manager.eventsAvailable('s1')).toThrow('not available')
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
    await restarted.manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await restarted.manager.waitForBackground('s1')
    await waitFor(() => checkpoints.getSessionCheckpoint(db, 's1')?.lastConsumedEventId === 2)

    expect(requestedAfter.slice(fetchCountAfterDrop)).toEqual(expect.arrayContaining([0, 1, 2]))
    expect(prompts.filter((prompt) => prompt.includes('event-1'))).toHaveLength(2)
    expect(prompts.filter((prompt) => prompt.includes('event-2'))).toHaveLength(1)
    database.closeDatabase()
  })
})

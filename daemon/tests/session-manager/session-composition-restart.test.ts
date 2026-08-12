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
  return { computer_id: 'c1', server_url: 'https://server.example', listen_port: 9628 }
}

function validContext(dir: string) {
  return {
    session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
    agent: {
      id: 'a1',
      computer_id: 'c1',
      display_name: 'Agent',
      description: '',
      provider_id: 'p1',
      runtime_type: 'claude',
      builtin_model: '',
      message_delivery_script: null,
      order: null,
      created_at: 1,
      updated_at: 2,
    },
    task: {
      id: 't1',
      num: 1,
      repo_id: 'r1',
      title: 'Task',
      description: '',
      status: 'open',
      agent_ids: ['a1'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: null,
      last_event_id: 0,
      related_ids: [],
      created_at: 1,
      updated_at: 2,
      closed_at: null,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
      next_run_at: null,
      workflow_stage: 'developing',
      privileged_mode: false,
      credential_ids: ['cred1'],
      referenced_repo_ids: [],
      auto_follow_up_enabled: false,
      auto_follow_up_last_activity_at: null,
    },
    repo: {
      id: 'r1',
      repo_type: 'local_path',
      computer_id: 'c1',
      git_url: null,
      branch: null,
      local_path: dir,
      description: null,
      subdirectory: null,
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 1,
      updated_at: 2,
    },
    memories: [],
  }
}

function strictCompositionFetch(context: ReturnType<typeof validContext>) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    const body = path.endsWith('execution-context/get')
      ? context
      : path.endsWith('credential/materialize')
        ? { credential_id: 'cred1', env_text: 'TOKEN=value', files: [] }
        : path.endsWith('provider/materialize')
          ? { provider_id: 'p1', env: { MODEL_TOKEN: 'value' } }
          : { status: 'acknowledged', session_id: 's1', observed_status: 'idle' }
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
        computer_id: 'c1',
        server_url: 'https://server.invalid',
        listen_port: 9628,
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
      session_id: 's1',
      runtime_present: false,
      last_status: 'not_running',
    })
    expect(checkpoints.getSessionCheckpoint(restartedDb, 's1')).toEqual({
      session_id: 's1',
      runtime_session_id: 'runtime-1',
      last_consumed_event_id: 12,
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
      session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
      agent: {
        id: 'a1',
        computer_id: 'c1',
        display_name: 'Agent',
        description: '',
        provider_id: 'p1',
        runtime_type: 'claude',
        builtin_model: '',
        message_delivery_script: null,
        order: null,
        created_at: 1,
        updated_at: 2,
      },
      task: {
        id: 't1',
        num: 1,
        repo_id: 'r1',
        title: 'Task',
        description: '',
        status: 'open',
        agent_ids: ['a1'],
        paused_agent_ids: [],
        executor_agent_id: 'a1',
        reviewer_agent_id: null,
        last_event_id: 0,
        related_ids: [],
        created_at: 1,
        updated_at: 2,
        closed_at: null,
        is_recurring: false,
        recurrence_rule: null,
        dtstart: null,
        last_triggered_at: null,
        recurring_agent_ids: [],
        next_run_at: null,
        workflow_stage: 'developing',
        privileged_mode: false,
        credential_ids: ['cred1'],
        referenced_repo_ids: [],
        auto_follow_up_enabled: false,
        auto_follow_up_last_activity_at: null,
      },
      repo: {
        id: 'r1',
        repo_type: 'local_path',
        computer_id: 'c1',
        git_url: null,
        branch: null,
        local_path: dir,
        description: null,
        subdirectory: null,
        allow_init_script: false,
        init_sh: null,
        workdir_cache_json: null,
        credential_ids: [],
        created_at: 1,
        updated_at: 2,
      },
      memories: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname
        requests.push(path)
        const body = path.endsWith('execution-context/get')
          ? context
          : path.endsWith('credential/materialize')
            ? { credential_id: 'cred1', env_text: 'TOKEN=CANARY', files: [] }
            : path.endsWith('provider/materialize')
              ? { provider_id: 'p1', env: { MODEL_TOKEN: 'CANARY' } }
              : { status: 'acknowledged', session_id: 's1', observed_status: 'idle' }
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
        computer_id: 'c1',
        server_url: 'https://server.example',
        listen_port: 9628,
      }),
      materialize: vi.fn(),
      rollback: vi.fn(),
      credentialRoot: join(dir, 'credentials'),
      createWorker: createWorker as never,
      prepareWorkdir: vi.fn(async () => dir),
    })

    await built.manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await built.manager.waitForBackground('s1')
    expect(createWorker).toHaveBeenCalledOnce()
    expect(requests).toEqual(
      expect.arrayContaining([
        '/api/daemon/execution-context/get',
        '/api/daemon/credential/materialize',
        '/api/daemon/provider/materialize',
      ]),
    )
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toEqual({
      session_id: 's1',
      runtime_session_id: 'fresh-runtime',
      last_consumed_event_id: 0,
    })
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
      runtime_present: true,
      last_status: 'idle',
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
    await built.manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await built.manager.waitForBackground('s1')
    expect(createWorker).toHaveBeenCalledOnce()
    expect(checkpoints.getSessionCheckpoint(db, 's1')).toEqual({
      session_id: 's1',
      runtime_session_id: 'runtime-1',
      last_consumed_event_id: 12,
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
      `CREATE TRIGGER reject_fresh_reset BEFORE UPDATE OF runtime_session_id ON session_checkpoints WHEN NEW.runtime_session_id IS NULL BEGIN SELECT RAISE(ABORT, 'RESET_CANARY'); END`,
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
    await built.manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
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
      session_id: 's1',
      runtime_session_id: 'stale-runtime',
      last_consumed_event_id: 12,
    })
    expect(built.manager.status(['s1']).sessions[0]).toMatchObject({
      runtime_present: false,
      last_status: 'failed',
      ended_reason: 'prepare_failed',
    })
    database.closeDatabase()
  })
})

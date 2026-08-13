import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import * as schema from '../../src/db/schema'
import { createRouter } from '../../src/router-setup'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'
import {
  createSessionComposition,
  prepareExecutionWorkdir,
} from '../../src/session-manager/session-composition'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const dirs: string[] = []
const transports: DaemonTransport[] = []
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
async function absent(path: string) {
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}
function context(_root: string) {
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
      credential_ids: [],
      referenced_repo_ids: [],
      auto_follow_up_enabled: false,
      auto_follow_up_last_activity_at: null,
    },
    repo: {
      id: 'r1',
      repo_type: 'git',
      computer_id: null,
      git_url: 'https://example/repo.git',
      branch: 'main',
      local_path: null,
      description: null,
      subdirectory: 'src',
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

async function startProduction(
  root: string,
  responseContext:
    | object
    | ((request: Record<string, string>) => object | Promise<object>) = context(root),
  holdPrepare = false,
) {
  vi.stubEnv('BEECODEAI_DIR', root)
  const nativeFetch = globalThis.fetch
  const requests: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'server.example') return nativeFetch(input, init)
      if (url.pathname !== '/api/daemon/execution-context/get')
        throw new Error(`unexpected Server request: ${url.pathname}`)
      const request = JSON.parse(String(init?.body)) as Record<string, string>
      requests.push(request)
      const response =
        typeof responseContext === 'function' ? await responseContext(request) : responseContext
      return Response.json(response)
    }),
  )
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const sqlite = new Database(':memory:')
  sqlite.exec(
    'CREATE TABLE session_checkpoints (session_id TEXT PRIMARY KEY, runtime_session_id TEXT, last_consumed_event_id INTEGER NOT NULL DEFAULT 0)',
  )
  const db = drizzle(sqlite, { schema })
  const { manager } = createSessionComposition({
    db,
    registry,
    getComputerConfig: () => ({
      computer_id: 'c1',
      server_url: 'https://server.example',
      listen_port: 0,
    }),
    materialize: vi.fn(),
    rollback: vi.fn(),
    credentialRoot: join(root, 'session-materializations'),
    createWorker: vi.fn(),
    prepareWorkdir: holdPrepare
      ? (vi.fn(async () => await new Promise<string>(() => undefined)) as never)
      : vi.fn(),
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { port: (await transport.start()).port, requests, manager }
}
async function post(port: number, path: string, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
describe('daemon session cleanup HTTP', () => {
  it('removes only canonical Session assets, is idempotent, and preserves every checkpoint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-cleanup-'))
    dirs.push(root)
    const store = join(root, 'tasks/t1/sessions/s1.sqlite')
    const wrapper = join(root, 'tasks/t1/sessions/s1/wrappers')
    const workdir = join(root, 'tasks/t1/workdirs/a1')
    const cache = join(root, 'session-event-cache/s1')
    const materialization = join(root, 'session-materializations/s1')
    await Promise.all(
      [wrapper, join(workdir, 'src'), cache, materialization].map((path) =>
        mkdir(path, { recursive: true }),
      ),
    )
    await Promise.all([
      writeFile(join(wrapper, 'worker'), 'x'),
      writeFile(join(workdir, 'repo'), 'x'),
      writeFile(join(workdir, 'src', 'subdir-canary'), 'x'),
      writeFile(join(cache, 'upload'), 'x'),
      writeFile(join(materialization, 'secret'), 'x'),
    ])
    const writer = new SessionMessageWriter('s1', store)
    writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: '{"text":"one"}',
        },
      ],
    )
    writer.close()
    await writeFile(`${store}.writer-lease`, 'lease')
    const checkpointDb = new Database(join(root, 'checkpoint.db'))
    checkpointDb.exec(
      'CREATE TABLE session_checkpoints (session_id TEXT PRIMARY KEY, runtime_session_id TEXT, last_consumed_event_id INTEGER NOT NULL)',
    )
    checkpointDb
      .prepare('INSERT INTO session_checkpoints VALUES (?, ?, ?)')
      .run('s1', 'runtime-canary', 42)
    checkpointDb
      .prepare('INSERT INTO session_checkpoints VALUES (?, ?, ?)')
      .run('other', 'other-runtime', 99)
    const before = checkpointDb
      .prepare('SELECT * FROM session_checkpoints ORDER BY session_id')
      .all()
    const { port, requests } = await startProduction(root)
    expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toEqual({
      status: 200,
      body: { status: 'cleaned' },
    })
    expect(requests).toEqual([{ session_id: 's1' }])
    await Promise.all(
      [store, `${store}.writer-lease`, wrapper, workdir, cache, materialization].map(absent),
    )
    expect(
      checkpointDb.prepare('SELECT * FROM session_checkpoints ORDER BY session_id').all(),
    ).toEqual(before)
    expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toEqual({
      status: 200,
      body: { status: 'cleaned' },
    })
    expect(
      checkpointDb.prepare('SELECT * FROM session_checkpoints ORDER BY session_id').all(),
    ).toEqual(before)
    expect(await post(port, 'daemon/session/messages', { session_id: 's1' })).toMatchObject({
      status: 404,
      body: { code: 'MessageStoreNotFound' },
    })
    checkpointDb.close()
  })
})

it('rejects cleanup before deleting when another active Session shares the canonical workdir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-shared-'))
  dirs.push(root)
  const workdir = join(root, 'tasks/t1/workdirs/a1')
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(workdir, { recursive: true })
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(join(workdir, 'canary'), 'keep')
  await writeFile(store, 'keep')

  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const manager = new SessionManager({
    prepare: async () => await new Promise<never>(() => undefined),
    resolveCleanupAssets: async () => ({
      managedRoot: root,
      storePath: store,
      wrapperPath: join(root, 'tasks/t1/sessions/s1/wrappers'),
      workdirReferencePath: workdir,
      workdirDeletePath: workdir,
      eventCachePath: join(root, 'session-event-cache/s1'),
      materializationPath: join(root, 'session-materializations/s1'),
    }),
  })
  await manager.ensure({ session_id: 's2', task_id: 't1', agent_id: 'a1' })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  const port = (await transport.start()).port

  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  expect(await stat(store)).toBeDefined()
  expect(await stat(join(workdir, 'canary'))).toBeDefined()
})

it('rejects an active target and an active stream before resolving or deleting assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-active-'))
  dirs.push(root)
  const store = join(root, 'store')
  await writeFile(store, 'keep')
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const { SessionStreamBuffer } = await import('../../src/session/buffer')
  const buffer = new SessionStreamBuffer('streamed')
  buffer.addListener(() => undefined)
  const resolveAssets = vi.fn(async (sessionId: string) => ({
    managedRoot: root,
    storePath: store,
    wrapperPath: join(root, sessionId, 'wrappers'),
    workdirReferencePath: join(root, sessionId, 'workdir'),
    workdirDeletePath: join(root, sessionId, 'workdir'),
    eventCachePath: join(root, sessionId, 'cache'),
    materializationPath: join(root, sessionId, 'materialized'),
  }))
  const manager = new SessionManager({
    prepare: async () => await new Promise<never>(() => undefined),
    resolveCleanupAssets: resolveAssets,
    resolveLiveBuffer: (id) => (id === 'streamed' ? buffer : undefined),
  })
  await manager.ensure({ session_id: 'active', task_id: 't1', agent_id: 'a1' })
  await expect(manager.cleanup('active')).rejects.toMatchObject({ code: 'SessionUnavailable' })
  await expect(manager.cleanup('streamed')).rejects.toMatchObject({ code: 'SessionUnavailable' })
  expect(resolveAssets).not.toHaveBeenCalled()
  expect(await stat(store)).toBeDefined()
})

it('rejects a symlinked target before deleting any asset and leaves the external canary intact', async () => {
  const { symlink } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-symlink-'))
  const outside = await mkdtemp(join(tmpdir(), 'session-cleanup-outside-'))
  dirs.push(root, outside)
  const store = join(root, 'store')
  await writeFile(store, 'keep')
  await writeFile(join(outside, 'canary'), 'outside')
  await symlink(outside, join(root, 'workdir'))
  const { cleanupSessionAssets } = await import('../../src/session-manager/session-cleanup')
  await expect(
    cleanupSessionAssets({
      managedRoot: root,
      storePath: store,
      wrapperPath: join(root, 'wrapper'),
      workdirReferencePath: join(root, 'workdir'),
      workdirDeletePath: join(root, 'workdir'),
      eventCachePath: join(root, 'cache'),
      materializationPath: join(root, 'materialized'),
    }),
  ).rejects.toMatchObject({ code: 'InternalError' })
  expect(await stat(store)).toBeDefined()
  expect(await stat(join(outside, 'canary'))).toBeDefined()
})

it('reports a partial deletion failure and a repeated cleanup converges without false success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-partial-'))
  dirs.push(root)
  const store = join(root, 'store')
  await writeFile(store, 'keep')
  let calls = 0
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const { cleanupSessionAssets } = await import('../../src/session-manager/session-cleanup')
  const assets = {
    managedRoot: root,
    storePath: store,
    wrapperPath: join(root, 'wrapper'),
    workdirReferencePath: join(root, 'workdir'),
    workdirDeletePath: join(root, 'workdir'),
    eventCachePath: join(root, 'cache'),
    materializationPath: join(root, 'materialized'),
  }
  const manager = new SessionManager({
    prepare: vi.fn(),
    resolveCleanupAssets: async () => assets,
    cleanupAssets: async (value) => {
      calls++
      if (calls === 1) {
        await rm(value.storePath, { force: true })
        throw new Error('IO canary')
      }
      await cleanupSessionAssets(value)
    },
  })
  await expect(manager.cleanup('s1')).rejects.toThrow('IO canary')
  await absent(store)
  await expect(manager.cleanup('s1')).resolves.toEqual({ status: 'cleaned' })
})

it('does not delete an external local_path workdir while cleaning Session-private assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-local-'))
  const external = await mkdtemp(join(tmpdir(), 'session-cleanup-local-external-'))
  dirs.push(root, external)
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(store, 'store')
  await writeFile(join(external, 'canary'), 'keep')
  const localContext = context(root)
  localContext.repo.repo_type = 'local_path'
  localContext.repo.computer_id = 'c1'
  localContext.repo.git_url = null
  localContext.repo.branch = null
  localContext.repo.local_path = external
  localContext.repo.subdirectory = null
  const { port } = await startProduction(root, localContext)
  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toEqual({
    status: 200,
    body: { status: 'cleaned' },
  })
  await absent(store)
  expect(await stat(join(external, 'canary'))).toBeDefined()
})

it('reserves the Session lane while cleanup awaits context so ensure cannot race into deletion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-race-'))
  dirs.push(root)
  const store = join(root, 'store')
  await writeFile(store, 'keep')
  let release!: () => void
  const contextGate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered!: () => void
  const contextEntered = new Promise<void>((resolve) => {
    entered = resolve
  })
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const manager = new SessionManager({
    prepare: vi.fn(),
    resolveCleanupAssets: async () => {
      entered()
      await contextGate
      return {
        managedRoot: root,
        storePath: store,
        wrapperPath: join(root, 'wrapper'),
        workdirReferencePath: join(root, 'workdir'),
        workdirDeletePath: join(root, 'workdir'),
        eventCachePath: join(root, 'cache'),
        materializationPath: join(root, 'materialized'),
      }
    },
  })
  const cleanup = manager.cleanup('s1')
  await contextEntered
  await expect(
    manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
  ).rejects.toMatchObject({ code: 'SessionUnavailable' })
  expect(await stat(store)).toBeDefined()
  release()
  await expect(cleanup).resolves.toEqual({ status: 'cleaned' })
})

it('cleans a terminal entry without requiring status acknowledgement first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-terminal-'))
  dirs.push(root)
  const store = join(root, 'store')
  await writeFile(store, 'keep')
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const manager = new SessionManager({
    prepare: async () => ({ close: async () => undefined, status: () => 'idle' as const }),
    resolveCleanupAssets: async () => ({
      managedRoot: root,
      storePath: store,
      wrapperPath: join(root, 'wrapper'),
      workdirReferencePath: join(root, 'workdir'),
      workdirDeletePath: join(root, 'workdir'),
      eventCachePath: join(root, 'cache'),
      materializationPath: join(root, 'materialized'),
    }),
  })
  await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  await manager.waitForBackground('s1')
  manager.observeRuntimeTerminal('s1', 'ended')
  expect(manager.listSessionIds()).toContain('s1')
  await expect(manager.cleanup('s1')).resolves.toEqual({ status: 'cleaned' })
  await absent(store)
})

it('uses the production git subdirectory binding to reject an active shared workdir before deletion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-prod-shared-'))
  dirs.push(root)
  const workdir = join(root, 'tasks/t1/workdirs/a1')
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(join(workdir, 'src'), { recursive: true })
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(store, 'store')
  await writeFile(join(workdir, 'root-canary'), 'keep')
  await writeFile(join(workdir, 'src', 'subdir-canary'), 'keep')
  let s2Requests = 0
  const contextFor = async (request: Record<string, string>) => {
    if (request.session_id === 's2' && ++s2Requests === 1) await new Promise<never>(() => undefined)
    const value = context(root)
    value.session.id = request.session_id
    value.session.task_id = request.task_id ?? 't1'
    value.session.agent_id = request.agent_id ?? 'a1'
    return value
  }
  const { port, manager } = await startProduction(root, contextFor)
  await manager.ensure({ session_id: 's2', task_id: 't1', agent_id: 'a1' })
  expect(manager.listSessionIds()).toContain('s2')
  expect(manager.listRuntimeSessionIds()).toContain('s2')
  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  expect(await stat(store)).toBeDefined()
  expect(await stat(join(workdir, 'root-canary'))).toBeDefined()
  expect(await stat(join(workdir, 'src', 'subdir-canary'))).toBeDefined()
})

it('cleans a production terminal entry over HTTP before status acknowledgement using its full relationship', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-prod-terminal-'))
  dirs.push(root)
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(store, 'store')
  const { port, manager, requests } = await startProduction(root)
  await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  manager.observeRuntimeTerminal('s1', 'ended')
  expect(manager.listSessionIds()).toContain('s1')
  requests.splice(0)
  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toEqual({
    status: 200,
    body: { status: 'cleaned' },
  })
  expect(requests).toContainEqual({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  await absent(store)
})

it('runs managed Git preflight and rejects a realpath-escaping subdirectory during prepare', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-prepare-realpath-'))
  const outside = await mkdtemp(join(tmpdir(), 'session-prepare-outside-'))
  dirs.push(root, outside)
  vi.stubEnv('BEECODEAI_DIR', root)
  const managedRoot = join(root, 'tasks/t1/workdirs/a1')
  await mkdir(managedRoot, { recursive: true })
  await symlink(outside, join(managedRoot, 'src'))
  const prepareManagedRoot = vi.fn(async () => managedRoot)
  const prepareRepository = vi.fn(async () => [])

  await expect(
    prepareExecutionWorkdir(context(root) as never, prepareManagedRoot, prepareRepository),
  ).rejects.toThrow('escapes managed root')
  expect(prepareManagedRoot).toHaveBeenCalledWith('a1', 't1')
  expect(prepareRepository).toHaveBeenCalledWith(managedRoot, expect.objectContaining({ id: 'r1' }))
})

it('does not create a missing local_path or delete Session assets when cleanup resolves it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-local-missing-'))
  dirs.push(root)
  const missing = join(root, 'external-missing')
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(store, 'store')
  const localContext = context(root)
  localContext.repo.repo_type = 'local_path'
  localContext.repo.computer_id = 'c1'
  localContext.repo.git_url = null
  localContext.repo.branch = null
  localContext.repo.local_path = missing
  localContext.repo.subdirectory = null
  const { port } = await startProduction(root, localContext)

  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toMatchObject({
    status: 500,
    body: { code: 'InternalError' },
  })
  await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await stat(store)).toBeDefined()
})

it('rejects cleanup when different textual Git bindings resolve to the same active workdir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-alias-'))
  dirs.push(root)
  const actual = join(root, 'actual-repo')
  const firstRoot = join(root, 'tasks/t1/workdirs/a1')
  const secondRoot = join(root, 'tasks/t2/workdirs/a2')
  await mkdir(join(actual, 'src'), { recursive: true })
  await mkdir(join(firstRoot, '..'), { recursive: true })
  await mkdir(join(secondRoot, '..'), { recursive: true })
  await symlink(actual, firstRoot)
  await symlink(actual, secondRoot)
  const store = join(root, 'tasks/t1/sessions/s1.sqlite')
  await mkdir(join(root, 'tasks/t1/sessions'), { recursive: true })
  await writeFile(store, 'store')
  let s2Requests = 0
  const contextFor = async (request: Record<string, string>) => {
    if (request.session_id === 's2' && ++s2Requests === 1) await new Promise<never>(() => undefined)
    const value = context(root)
    value.session.id = request.session_id
    value.session.task_id = request.session_id === 's2' ? 't2' : 't1'
    value.session.agent_id = request.session_id === 's2' ? 'a2' : 'a1'
    value.task.id = value.session.task_id
    value.agent.id = value.session.agent_id
    return value
  }
  const { port, manager } = await startProduction(root, contextFor)
  await manager.ensure({ session_id: 's2', task_id: 't2', agent_id: 'a2' })

  expect(await post(port, 'daemon/session/cleanup', { session_id: 's1' })).toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  expect(await stat(store)).toBeDefined()
  expect(await stat(join(actual, 'src'))).toBeDefined()
})

it('blocks new HTTP message readers and streams while cleanup owns the Session reservation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-reader-reservation-'))
  dirs.push(root)
  const store = join(root, 's1.sqlite')
  const writer = new SessionMessageWriter('s1', store)
  writer.close()
  let enterContext!: () => void
  let releaseContext!: () => void
  const contextEntered = new Promise<void>((resolve) => {
    enterContext = resolve
  })
  const contextGate = new Promise<void>((resolve) => {
    releaseContext = resolve
  })
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const manager = new SessionManager({
    prepare: vi.fn(),
    resolveMessageStorePath: async () => store,
    resolveCleanupAssets: async () => {
      enterContext()
      await contextGate
      return {
        managedRoot: root,
        storePath: store,
        wrapperPath: join(root, 'wrapper'),
        workdirReferencePath: join(root, 'workdir'),
        workdirDeletePath: join(root, 'workdir'),
        eventCachePath: join(root, 'cache'),
        materializationPath: join(root, 'materialized'),
      }
    },
  })
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    sessionManager: manager,
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  const port = (await transport.start()).port
  const cleanup = post(port, 'daemon/session/cleanup', { session_id: 's1' })
  await contextEntered

  await expect(post(port, 'daemon/session/messages', { session_id: 's1' })).resolves.toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  const blockedStream = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messages-stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ session_id: 's1', after_seq: 0 }),
  })
  expect(blockedStream.status).toBe(409)
  await expect(blockedStream.json()).resolves.toMatchObject({ code: 'SessionUnavailable' })
  expect(await stat(store)).toBeDefined()
  releaseContext()
  await expect(cleanup).resolves.toEqual({ status: 200, body: { status: 'cleaned' } })
})

it('rejects cleanup while an HTTP message reader or SSE stream holds the Store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cleanup-active-reader-'))
  dirs.push(root)
  const store = join(root, 's1.sqlite')
  const writer = new SessionMessageWriter('s1', store)
  writer.append(
    { runtimeType: 'claude', kind: 'raw', contentType: 'user_prompt', refSeq: null, content: '{}' },
    [
      {
        runtimeType: 'claude',
        kind: 'normalized',
        contentType: 'user_prompt',
        refSeq: null,
        content: '{"text":"one"}',
      },
    ],
  )
  let enterRead!: () => void
  let releaseRead!: () => void
  const readEntered = new Promise<void>((resolve) => {
    enterRead = resolve
  })
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve
  })
  let firstResolve = true
  const buffer = new (await import('../../src/session/buffer')).SessionStreamBuffer('s1')
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const assets = {
    managedRoot: root,
    storePath: store,
    wrapperPath: join(root, 'wrapper'),
    workdirReferencePath: join(root, 'workdir'),
    workdirDeletePath: join(root, 'workdir'),
    eventCachePath: join(root, 'cache'),
    materializationPath: join(root, 'materialized'),
  }
  const manager = new SessionManager({
    prepare: vi.fn(),
    resolveMessageStorePath: async () => {
      if (firstResolve) {
        firstResolve = false
        enterRead()
        await readGate
      }
      return store
    },
    resolveLiveBuffer: () => buffer,
    resolveCleanupAssets: async () => assets,
  })
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    sessionManager: manager,
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  const port = (await transport.start()).port
  const read = post(port, 'daemon/session/messages', { session_id: 's1' })
  await readEntered
  await expect(post(port, 'daemon/session/cleanup', { session_id: 's1' })).resolves.toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  releaseRead()
  await expect(read).resolves.toMatchObject({ status: 200 })

  const abort = new AbortController()
  const stream = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messages-stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ session_id: 's1', after_seq: 0 }),
    signal: abort.signal,
  })
  expect(stream.status).toBe(200)
  expect(buffer.listenerCount).toBe(1)
  await expect(post(port, 'daemon/session/cleanup', { session_id: 's1' })).resolves.toMatchObject({
    status: 409,
    body: { code: 'SessionUnavailable' },
  })
  expect(await stat(store)).toBeDefined()
  abort.abort()
  await stream.body?.cancel().catch(() => undefined)
  writer.close()
})

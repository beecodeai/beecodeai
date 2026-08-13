import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'
import { createSessionComposition } from '../../src/session-manager/session-composition'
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
function context(root: string) {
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
      repo_type: 'local_path',
      computer_id: 'c1',
      git_url: null,
      branch: null,
      local_path: root,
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

async function startProduction(root: string) {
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
      requests.push(JSON.parse(String(init?.body)))
      return Response.json(context(root))
    }),
  )
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const { manager } = createSessionComposition({
    db: {} as never,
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
    prepareWorkdir: vi.fn(),
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { port: (await transport.start()).port, requests }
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
      [wrapper, workdir, cache, materialization].map((path) => mkdir(path, { recursive: true })),
    )
    await Promise.all([
      writeFile(join(wrapper, 'worker'), 'x'),
      writeFile(join(workdir, 'repo'), 'x'),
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

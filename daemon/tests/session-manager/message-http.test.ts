import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'
import { createSessionComposition } from '../../src/session-manager/session-composition'
import { SessionManager } from '../../src/session-manager/session-manager'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const dirs: string[] = []
const transports: DaemonTransport[] = []
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function start(
  resolveMessageStorePath: (sessionId: string) => Promise<string>,
  busyTimeoutMs = 250,
) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const manager = new SessionManager({
    prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
    resolveMessageStorePath,
    messageStoreBusyTimeoutMs: busyTimeoutMs,
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return (await transport.start()).port
}

function validContext(repoPath: string) {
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
      local_path: repoPath,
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

async function startProductionComposition(serverResponse: () => Response) {
  const requests: unknown[] = []
  const nativeFetch = globalThis.fetch
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'server.example') return nativeFetch(input, init)
      const path = url.pathname
      if (path !== '/api/daemon/execution-context/get')
        throw new Error(`unexpected Server request: ${path}`)
      requests.push(JSON.parse(String(init?.body)))
      return serverResponse()
    }),
  )
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const { manager } = createSessionComposition({
    db: {} as never,
    registry,
    getComputerConfig: () => ({
      computer_id: 'c1',
      server_url: 'https://server.example',
      listen_port: 9628,
    }),
    materialize: vi.fn(),
    rollback: vi.fn(),
    credentialRoot: '/unused',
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

async function post(port: number, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

describe('daemon session messages HTTP', () => {
  it('pages normalized StreamEvents by Store seq while raw rows create legal gaps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter('s1', storePath)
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
          content: '{"text":"two"}',
        },
      ],
    )
    writer.close()
    const port = await start(async () => storePath)

    const first = await post(port, { session_id: 's1', after_seq: 0, limit: 1 })
    expect(first.status).toBe(200)
    expect(first.body).toEqual({
      events: [{ sessionId: 's1', seq: 2, type: 'UserPrompt', data: { text: 'one' } }],
      next_cursor: 2,
      has_more: true,
    })
    const second = await post(port, { session_id: 's1', after_seq: 2, before_seq: 5, limit: 10 })
    expect(second.body).toEqual({
      events: [{ sessionId: 's1', seq: 4, type: 'UserPrompt', data: { text: 'two' } }],
      next_cursor: 4,
      has_more: false,
    })
  })

  it('returns MessageStoreNotFound instead of empty history when the whole Store is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-missing-'))
    dirs.push(dir)
    const port = await start(async () => join(dir, 'missing.sqlite'))
    const result = await post(port, { session_id: 's1' })
    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
  })

  it('returns InternalError for an existing corrupt Store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-corrupt-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    await writeFile(storePath, 'not sqlite')
    const port = await start(async () => storePath)
    const result = await post(port, { session_id: 's1' })
    expect(result.status).toBe(500)
    expect(result.body).toMatchObject({ code: 'InternalError' })
  })

  it('replays through the production composition after the active Runtime entry is gone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-composition-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const storeDir = join(dir, 'tasks', 't1', 'sessions')
    await mkdir(storeDir, { recursive: true })
    const writer = new SessionMessageWriter('s1', join(storeDir, 's1.sqlite'))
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
          content: '{"text":"history"}',
        },
      ],
    )
    writer.close()
    const context = validContext(dir)
    const { port, requests } = await startProductionComposition(
      () =>
        new Response(JSON.stringify(context), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )

    const result = await post(port, { session_id: 's1' })

    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      events: [{ sessionId: 's1', seq: 2, type: 'UserPrompt', data: { text: 'history' } }],
    })
    expect(requests).toEqual([{ session_id: 's1' }])
  })

  it('returns a structured error when production composition cannot obtain context', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-context-error-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const { port, requests } = await startProductionComposition(
      () =>
        new Response(JSON.stringify({ code: 'SessionNotFound', message: 'missing' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    )

    const result = await post(port, { session_id: 's1' })

    expect(result.status).toBe(500)
    expect(result.body).toEqual({
      code: 'InternalError',
      message: 'Server request rejected: SessionNotFound',
    })
    expect(requests).toEqual([{ session_id: 's1' }])
  })

  it('returns MessageStoreNotFound through production composition when context exists but Store does not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-composition-missing-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const context = validContext(dir)
    const { port, requests } = await startProductionComposition(
      () =>
        new Response(JSON.stringify(context), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )

    const result = await post(port, { session_id: 's1' })

    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
    expect(requests).toEqual([{ session_id: 's1' }])
  })
})

it('returns JSON OutcomeUnknown after the explicit busy deadline and reads after lock release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'message-http-locked-'))
  dirs.push(dir)
  const storePath = join(dir, 's1.sqlite')
  const writer = new SessionMessageWriter('s1', storePath)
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
  writer.close()
  const locker = new Database(storePath)
  locker.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE')
  const port = await start(async () => storePath, 25)
  const started = Date.now()
  const locked = await post(port, { session_id: 's1' })
  expect(locked).toMatchObject({ status: 504, body: { code: 'OutcomeUnknown' } })
  expect(Date.now() - started).toBeGreaterThanOrEqual(20)
  expect(Date.now() - started).toBeLessThan(1_000)
  locker.exec('ROLLBACK')
  locker.close()
  await expect(post(port, { session_id: 's1' })).resolves.toMatchObject({
    status: 200,
    body: { events: [{ seq: 2 }] },
  })
})

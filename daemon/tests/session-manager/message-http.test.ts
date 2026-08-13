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
      credentialIds: [],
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
      localPath: repoPath,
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

async function startProductionComposition(serverResponse: () => Response) {
  const requests: unknown[] = []
  const nativeFetch = globalThis.fetch
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'server.example') return nativeFetch(input, init)
      const path = url.pathname
      if (path !== '/api/daemon/executionContext/get')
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
      computerId: 'c1',
      serverUrl: 'https://server.example',
      listenPort: 9628,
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

    const first = await post(port, { sessionId: 's1', afterSeq: 0, limit: 1 })
    expect(first.status).toBe(200)
    expect(first.body).toEqual({
      events: [{ sessionId: 's1', seq: 2, type: 'UserPrompt', data: { text: 'one' } }],
      nextCursor: 2,
      hasMore: true,
    })
    const second = await post(port, { sessionId: 's1', afterSeq: 2, beforeSeq: 5, limit: 10 })
    expect(second.body).toEqual({
      events: [{ sessionId: 's1', seq: 4, type: 'UserPrompt', data: { text: 'two' } }],
      nextCursor: 4,
      hasMore: false,
    })
  })

  it('returns MessageStoreNotFound instead of empty history when the whole Store is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-missing-'))
    dirs.push(dir)
    const port = await start(async () => join(dir, 'missing.sqlite'))
    const result = await post(port, { sessionId: 's1' })
    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
  })

  it('returns InternalError for an existing corrupt Store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-corrupt-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    await writeFile(storePath, 'not sqlite')
    const port = await start(async () => storePath)
    const result = await post(port, { sessionId: 's1' })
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

    const result = await post(port, { sessionId: 's1' })

    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      events: [{ sessionId: 's1', seq: 2, type: 'UserPrompt', data: { text: 'history' } }],
    })
    expect(requests).toEqual([{ sessionId: 's1' }])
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

    const result = await post(port, { sessionId: 's1' })

    expect(result.status).toBe(500)
    expect(result.body).toEqual({
      code: 'InternalError',
      message: 'Server request rejected: SessionNotFound',
    })
    expect(requests).toEqual([{ sessionId: 's1' }])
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

    const result = await post(port, { sessionId: 's1' })

    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
    expect(requests).toEqual([{ sessionId: 's1' }])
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
  const locked = await post(port, { sessionId: 's1' })
  expect(locked).toMatchObject({ status: 504, body: { code: 'OutcomeUnknown' } })
  expect(Date.now() - started).toBeGreaterThanOrEqual(20)
  expect(Date.now() - started).toBeLessThan(1_000)
  locker.exec('ROLLBACK')
  locker.close()
  await expect(post(port, { sessionId: 's1' })).resolves.toMatchObject({
    status: 200,
    body: { events: [{ seq: 2 }] },
  })
})

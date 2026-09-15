import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function start(
  resolveMessageStorePath: (sessionId: number) => Promise<string>,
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
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 859458,
      serverUrl: 'https://server.example',
      computerToken,
    }),
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return (await transport.start()).port
}

async function startProductionComposition(serverResponse: () => Response) {
  const requests: Array<{ path: string; body: unknown }> = []
  const nativeFetch = globalThis.fetch
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'server.example') return nativeFetch(input, init)
      const path = url.pathname
      if (path !== '/api/daemon/session/binding/get')
        throw new Error(`unexpected Server request: ${path}`)
      requests.push({ path, body: JSON.parse(String(init?.body)) })
      return serverResponse()
    }),
  )
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const { manager } = createSessionComposition({
    db: {} as never,
    registry,
    getComputerConfig: () => ({
      computerId: 859458,
      serverUrl: 'https://server.example',
      computerToken,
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
    instanceId: 'instance-test',
    getComputerConfig: () => ({
      computerId: 859458,
      serverUrl: 'https://server.example',
      computerToken,
    }),
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { port: (await transport.start()).port, requests }
}

async function post(port: number, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messages`, {
    method: 'POST',
    headers: { authorization: `Computer ${computerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

describe('daemon session messages HTTP', () => {
  it('pages normalized StreamEvents by Store seq while raw rows create legal gaps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter(335153, storePath)
    for (const text of ['one', 'two', 'three', 'four', 'five']) {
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
            content: JSON.stringify({ text }),
          },
        ],
      )
    }
    writer.close()
    const port = await start(async () => storePath)

    const newest = await post(port, { sessionId: 335153, limit: 2 })
    expect(newest.status).toBe(200)
    expect(newest.body).toEqual({
      events: [
        {
          sessionId: 335153,
          seq: 8,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'four' },
        },
        {
          sessionId: 335153,
          seq: 10,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'five' },
        },
      ],
      nextCursor: 8,
      hasMore: true,
    })
    const older = await post(port, { sessionId: 335153, beforeSeq: 8, limit: 2 })
    expect(older.body).toEqual({
      events: [
        {
          sessionId: 335153,
          seq: 4,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'two' },
        },
        {
          sessionId: 335153,
          seq: 6,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'three' },
        },
      ],
      nextCursor: 4,
      hasMore: true,
    })
    const oldest = await post(port, { sessionId: 335153, beforeSeq: 4, limit: 2 })
    expect(oldest.body).toEqual({
      events: [
        {
          sessionId: 335153,
          seq: 2,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'one' },
        },
      ],
      nextCursor: 2,
      hasMore: false,
    })
    const forward = await post(port, { sessionId: 335153, afterSeq: 0, limit: 2 })
    expect(forward.body).toEqual({
      events: [
        {
          sessionId: 335153,
          seq: 2,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'one' },
        },
        {
          sessionId: 335153,
          seq: 4,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'two' },
        },
      ],
      nextCursor: 4,
      hasMore: true,
    })
    const boundedForward = await post(port, {
      sessionId: 335153,
      afterSeq: 4,
      beforeSeq: 10,
      limit: 2,
    })
    expect(boundedForward.body).toEqual({
      events: [
        {
          sessionId: 335153,
          seq: 6,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'three' },
        },
        {
          sessionId: 335153,
          seq: 8,
          timestamp: expect.any(Number),
          type: 'UserPrompt',
          data: { text: 'four' },
        },
      ],
      nextCursor: 8,
      hasMore: false,
    })
  })

  it('returns MessageStoreNotFound instead of empty history when the whole Store is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-missing-'))
    dirs.push(dir)
    const port = await start(async () => join(dir, 'missing.sqlite'))
    const result = await post(port, { sessionId: 335153 })
    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
  })

  it('returns InternalError for an existing corrupt Store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-corrupt-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    await writeFile(storePath, 'not sqlite')
    const port = await start(async () => storePath)
    const result = await post(port, { sessionId: 335153 })
    expect(result.status).toBe(500)
    expect(result.body).toMatchObject({ code: 'InternalError' })
  })

  it('replays through the production composition after the active Runtime entry is gone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-composition-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const storeDir = join(dir, 'tasks', '1013', 'sessions')
    await mkdir(storeDir, { recursive: true })
    const writer = new SessionMessageWriter(335153, join(storeDir, '335153.sqlite'))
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
    const { port, requests } = await startProductionComposition(
      () =>
        new Response(
          JSON.stringify({
            sessionId: 335153,
            taskId: 1013,
            agentId: 603396,
            computerId: 859458,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    )

    const result = await post(port, { sessionId: 335153 })

    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({
      events: [{ sessionId: 335153, seq: 2, type: 'UserPrompt', data: { text: 'history' } }],
    })
    const stream = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messagesStream`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${computerToken}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ sessionId: 335153, afterSeq: 0 }),
    })
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader()
    const frame = await reader.read()
    expect(new TextDecoder().decode(frame.value)).toContain('history')
    await reader.cancel()
    expect(requests).toEqual([
      { path: '/api/daemon/session/binding/get', body: { sessionId: 335153 } },
      { path: '/api/daemon/session/binding/get', body: { sessionId: 335153 } },
    ])
  })

  it('returns a structured error when production composition cannot obtain the Session binding', async () => {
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

    const result = await post(port, { sessionId: 335153 })

    expect(result.status).toBe(404)
    expect(result.body).toEqual({
      code: 'SessionNotFound',
      message: 'missing',
    })
    expect(requests).toEqual([
      { path: '/api/daemon/session/binding/get', body: { sessionId: 335153 } },
    ])
  })

  it('returns MessageStoreNotFound when the Session binding exists but the Store does not', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-composition-missing-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const { port, requests } = await startProductionComposition(
      () =>
        new Response(
          JSON.stringify({
            sessionId: 335153,
            taskId: 1013,
            agentId: 603396,
            computerId: 859458,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    )

    const result = await post(port, { sessionId: 335153 })

    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
    expect(requests).toEqual([
      { path: '/api/daemon/session/binding/get', body: { sessionId: 335153 } },
    ])
  })
})

it('returns JSON OutcomeUnknown after the explicit busy deadline and reads after lock release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'message-http-locked-'))
  dirs.push(dir)
  const storePath = join(dir, 's1.sqlite')
  const writer = new SessionMessageWriter(335153, storePath)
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
  locker.exec('PRAGMA journal_mode=DELETE')
  locker.exec(
    'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE messages SET content = content',
  )
  const port = await start(async () => storePath, 25)
  const started = Date.now()
  const locked = await post(port, { sessionId: 335153 })
  expect(locked).toMatchObject({ status: 504, body: { code: 'OutcomeUnknown' } })
  expect(Date.now() - started).toBeGreaterThanOrEqual(20)
  expect(Date.now() - started).toBeLessThan(1_000)
  locker.exec('ROLLBACK')
  locker.close()
  await expect(post(port, { sessionId: 335153 })).resolves.toMatchObject({
    status: 200,
    body: { events: [{ seq: 2 }] },
  })
})

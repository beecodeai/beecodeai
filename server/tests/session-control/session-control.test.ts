import { createServer, type Server } from 'node:http'
import { Client } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { computerTokenHash } from '../../src/computer-token.js'
import {
  DaemonClient,
  DaemonClientError,
  type DaemonTransport,
  DEFAULT_DAEMON_TIMEOUT_MS,
} from '../../src/daemon-client.js'
import type { ServerOrm } from '../../src/db/database.js'
import { SessionCoordinator } from '../../src/session-coordinator.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const servers: Server[] = []
const databases: OpenTestDatabase[] = []
const coordinators: SessionCoordinator[] = []
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
afterEach(async () => {
  for (const coordinator of coordinators.splice(0).reverse()) await coordinator.stop()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  for (const database of databases.splice(0)) await database.cleanup()
})
function trackCoordinator(coordinator: SessionCoordinator): SessionCoordinator {
  coordinators.push(coordinator)
  return coordinator
}
async function fake(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('address')
  return `http://127.0.0.1:${address.port}`
}

/** 测试替身：把 DaemonClient 的隧道 fetch 适配到测试 fake fetch / fake HTTP server。 */
function transportFromFetch(fetcher: typeof fetch, base?: string): DaemonTransport {
  return {
    fetcherFor: () =>
      (async (input, init) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          'http://daemon.tunnel',
        )
        if (!base) return fetcher(input, init)
        const headers = new Headers(init?.headers)
        if (!headers.has('authorization')) headers.set('authorization', `Computer ${computerToken}`)
        return fetch(`${base}${url.pathname}${url.search}`, {
          ...init,
          headers,
          redirect: 'error',
        })
      }) as typeof fetch,
    isReachable: () => true,
    recordSuccess: () => {},
  }
}
function clientAt(base: string, options: { timeoutMs?: number } = {}): DaemonClient {
  return new DaemonClient({ ...options, transport: transportFromFetch(fetch, base) })
}

describe('typed daemon client', () => {
  it('uses the shared 30 second request timeout by default', async () => {
    vi.useFakeTimers()
    try {
      const request = new DaemonClient({
        transport: transportFromFetch(
          ((_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true,
              })
            })) as typeof fetch,
        ),
      }).transient(
        1,
        'runtime/runtimeInfo',
        {},
        z.object({ items: z.array(z.unknown()) }).strict(),
        'rid',
      )
      let settled = false
      void request.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )

      expect(DEFAULT_DAEMON_TIMEOUT_MS).toBe(30_000)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(request).rejects.toMatchObject({ code: 'DaemonTimeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the fixed ensure path/body and validates the response', async () => {
    const seen: { url?: string; body?: unknown } = {}
    const endpoint = await fake(async (req, res) => {
      seen.url = req.url
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      seen.body = JSON.parse(Buffer.concat(chunks).toString())
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({ status: 'accepted', lastStatus: 'preparing', disposition: 'started' }),
      )
    })
    const result = await clientAt(endpoint, { timeoutMs: 100 }).ensure(
      1,
      {
        sessionId: 1,
        taskId: 1,
        agentId: 1,
      },
      'rid',
    )
    expect(seen).toEqual({
      url: '/api/daemon/session/ensure',
      body: { sessionId: 1, taskId: 1, agentId: 1 },
    })
    expect(result.status).toBe('accepted')
  })

  it('recognizes a structured business error on a failed HTTP response', async () => {
    const client = new DaemonClient({
      transport: transportFromFetch((async () =>
        Response.json(
          {
            code: 'FutureDaemonBusinessError',
            message: 'future safe detail',
            data: { retry: false },
          },
          { status: 418 },
        )) as typeof fetch),
    })
    await expect(
      client.transient(
        1,
        'runtime/runtimeInfo',
        {},
        z.object({ items: z.array(z.unknown()) }).strict(),
        'rid',
      ),
    ).rejects.toMatchObject({
      code: 'DaemonRpcError',
      message: 'future safe detail',
      data: {
        status: 418,
        code: 'FutureDaemonBusinessError',
        data: { retry: false },
      },
    })
  })

  it('does not scan a 2xx response for an error envelope', async () => {
    const client = new DaemonClient({
      transport: transportFromFetch((async () =>
        Response.json({
          code: 'FutureDaemonBusinessError',
          message: 'future safe detail',
        })) as typeof fetch),
    })

    await expect(
      client.transient(
        1,
        'runtime/runtimeInfo',
        {},
        z.object({ items: z.array(z.unknown()) }).strict(),
        'rid',
      ),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
  })

  it('accepts turn_error as a live Runtime status from ensure and status', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) void _
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/session/ensure')) {
        res.end(
          JSON.stringify({
            status: 'already_exists',
            lastStatus: 'turn_error',
            disposition: 'started',
          }),
        )
        return
      }
      res.end(
        JSON.stringify({
          sessions: [
            {
              sessionId: 1,
              runtimePresent: true,
              lastStatus: 'turn_error',
              workdir: '/runtime/s',
              checkpoint: null,
            },
          ],
        }),
      )
    })
    const client = clientAt(endpoint, { timeoutMs: 100 })
    await expect(client.ensure(1, { sessionId: 1, taskId: 1, agentId: 1 }, 'rid')).resolves.toEqual(
      { status: 'already_exists', lastStatus: 'turn_error', disposition: 'started' },
    )
    await expect(client.status(1, [1], 'rid')).resolves.toMatchObject({
      sessions: [{ sessionId: 1, lastStatus: 'turn_error' }],
    })
  })

  it('allows a longer deadline for a known long transient operation', async () => {
    const delayed = await fake((_req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true}')
      }, 30)
    })
    await expect(
      clientAt(delayed, { timeoutMs: 10 }).transient(
        1,
        'pullRequest/merge',
        {},
        z.object({ ok: z.literal(true) }).strict(),
        'rid',
        undefined,
        100,
      ),
    ).resolves.toEqual({ ok: true })
  })

  it('gets the unparameterized Daemon status and maps transport failures', async () => {
    const slow = await fake((_req, _res) => {})
    await expect(clientAt(slow, { timeoutMs: 10 }).daemonStatus(1, 'rid')).rejects.toMatchObject({
      code: 'DaemonTimeout',
    })
    let method = ''
    let url = ''
    const status = await fake((req, res) => {
      method = req.method ?? ''
      url = req.url ?? ''
      res.setHeader('content-type', 'application/json')
      res.end('{"computerId":1,"instanceId":"instance-current","extra":true}')
    })
    await expect(
      clientAt(status, { timeoutMs: 100 }).daemonStatus(1, 'rid'),
    ).resolves.toMatchObject({ computerId: 1, instanceId: 'instance-current', extra: true })
    expect({ method, url }).toEqual({ method: 'GET', url: '/api/daemon/status' })
    const businessError = await fake((_req, res) => {
      res.statusCode = 418
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          code: 'FutureDaemonStatusError',
          message: 'future status error',
          data: { marker: 418 },
        }),
      )
    })
    await expect(
      clientAt(businessError, { timeoutMs: 100 }).daemonStatus(1, 'rid'),
    ).rejects.toMatchObject({
      code: 'DaemonRpcError',
      message: 'future status error',
      data: {
        status: 418,
        code: 'FutureDaemonStatusError',
        data: { marker: 418 },
      },
    })
    const successWithCode = await fake((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end('{"code":"StatusLabel","message":"ready"}')
    })
    await expect(
      clientAt(successWithCode, { timeoutMs: 100 }).daemonStatus(1, 'rid'),
    ).resolves.toEqual({ code: 'StatusLabel', message: 'ready' })
    const malformed = await fake((_req, res) => res.end('null'))
    await expect(
      clientAt(malformed, { timeoutMs: 100 }).daemonStatus(1, 'rid'),
    ).rejects.toBeInstanceOf(DaemonClientError)
  })

  it('limits only Workfile response headers and returns the body stream without reading it', async () => {
    let fetchSignal: AbortSignal | undefined
    const client = new DaemonClient({
      timeoutMs: 10,
      transport: transportFromFetch((async (_input, init) => {
        fetchSignal = init?.signal ?? undefined
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode('current'))
              controller.close()
            },
          }),
          { headers: { 'content-length': '7', 'content-type': 'text/plain' } },
        )
      }) as typeof fetch),
    })

    const response = await client.stream(1, 'workfile/read', {}, 'rid')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(fetchSignal?.aborted).toBe(false)
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe('current')
    expect(response.bodyUsed).toBe(true)
  })

  it('propagates caller cancellation to an active Workfile relay', async () => {
    let fetchSignal: AbortSignal | undefined
    const caller = new AbortController()
    const client = new DaemonClient({
      timeoutMs: 100,
      transport: transportFromFetch((async (_input, init) => {
        fetchSignal = init?.signal ?? undefined
        return new Response(new ReadableStream<Uint8Array>())
      }) as typeof fetch),
    })

    await client.stream(1, 'workfile/read', {}, 'rid', caller.signal)
    caller.abort('client disconnected')

    expect(fetchSignal?.aborted).toBe(true)
  })
})

type CoordinatorFixture = {
  db: ServerOrm
  target: OpenTestDatabase
  sessionId: number
  computerId: number
}
async function coordinatorFixture(): Promise<CoordinatorFixture> {
  const target = await openTestDatabase('session_coordinator')
  databases.push(target)
  await target.client.query(`
    INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","deletedAt","createdAt","updatedAt") VALUES (1,1,'C',decode('${computerTokenHash(computerToken).toString('hex')}','hex'),NULL,1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','x',1,1);
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","createdAt","updatedAt") VALUES (1,1,'T','','open','[1]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1);
  `)
  await encryptSeededSecrets(target.database.orm)
  return { db: target.database.orm, target, sessionId: 1, computerId: 1 }
}
async function until(check: () => boolean, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/** 统计协调器发出的「sessions JOIN computers」查询次数：批量入队后应为 1，重试时再 1。 */
function captureSessionJoins() {
  const statements: string[] = []
  const original = Client.prototype.query
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string } | undefined
    statements.push(typeof first === 'string' ? first : (first?.text ?? ''))
    return (original as (...params: unknown[]) => unknown).apply(this, args)
  } as typeof Client.prototype.query
  return {
    sessionJoins: () =>
      statements.filter((text) => /from "sessions"\s+inner join "computers"/i.test(text)).length,
    restore: () => {
      Client.prototype.query = original
    },
  }
}

describe('session coordinator reconciliation', () => {
  it('aborts a blocked request on stop, waits for release, and never retries', async () => {
    const { db, sessionId } = await coordinatorFixture()
    let calls = 0
    let aborted = false
    const client = new DaemonClient({
      timeoutMs: 10_000,
      transport: transportFromFetch((async (_input, init) => {
        calls++
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        })
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    coordinator.enqueueSession(sessionId)
    await until(() => calls === 1)
    await coordinator.stop()
    expect(aborted).toBe(true)
    expect((coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size).toBe(0)
    expect(calls).toBe(1)
    coordinator.enqueueSession(sessionId)
    expect(calls).toBe(1)
  })

  it('wakeTask reads the task sessions once and drives every job from the snapshot', async () => {
    const { db, target } = await coordinatorFixture()
    await target.client.query(
      'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,\'Agent 2\',1,\'claude\',1,1),(3,\'Agent 3\',1,\'claude\',1,1);' +
        'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,1,2,1,\'active\',1,1),(3,1,3,1,\'active\',1,1);',
    )
    const ensured: number[] = []
    const client = new DaemonClient({
      timeoutMs: 50,
      transport: transportFromFetch((async (input, init) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/session/ensure')) {
          ensured.push(JSON.parse(String(init?.body)).sessionId)
          return Response.json({ status: 'accepted', lastStatus: 'preparing', disposition: 'noop' })
        }
        return Response.json({ status: 'accepted' })
      }) as typeof fetch),
    })
    const capture = captureSessionJoins()
    try {
      const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
      await coordinator.wakeTask(1)
      await until(() => ensured.length === 3)
      await until(() => (coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size === 0)
      expect(new Set(ensured)).toEqual(new Set([1, 2, 3]))
      // 批量查询 1 次；job 用快照，不再各查一次。
      expect(capture.sessionJoins()).toBe(1)
      await coordinator.stop()
    } finally {
      capture.restore()
    }
  })

  it('re-reads the session row when a failed job retries', async () => {
    const { db } = await coordinatorFixture()
    let failures = 0
    const client = new DaemonClient({
      timeoutMs: 50,
      transport: transportFromFetch((async () => {
        if (failures === 0) {
          failures += 1
          return Response.json({ code: 'X', message: 'boom' }, { status: 500 })
        }
        return Response.json({ status: 'accepted', lastStatus: 'preparing', disposition: 'noop' })
      }) as typeof fetch),
    })
    const capture = captureSessionJoins()
    try {
      const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
      await coordinator.wakeTask(1)
      await until(() => failures === 1)
      await until(() => (coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size === 0)
      // 批量查询 1 次 + 失败重试重新读 1 次。
      expect(capture.sessionJoins()).toBe(2)
      await coordinator.stop()
    } finally {
      capture.restore()
    }
  })

  it('does not rebuild active work on startup and still wakes it for new work', async () => {
    const { db } = await coordinatorFixture()
    const paths: string[] = []
    const client = new DaemonClient({
      timeoutMs: 50,
      transport: transportFromFetch((async (input) => {
        paths.push(new URL(String(input)).pathname)
        const path = new URL(String(input)).pathname
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'accepted', lastStatus: 'preparing', disposition: 'started' }
            : { status: 'accepted' },
        )
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    await coordinator.startup()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(paths).toEqual([])

    await coordinator.wakeTask(1)
    await until(() => paths.includes('/api/daemon/session/eventsAvailable'))
    await until(() => (coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size === 0)
    expect(paths).toEqual(['/api/daemon/session/ensure', '/api/daemon/session/eventsAvailable'])
    await coordinator.stop()
  })

  it('recovers all active sessions on a new Daemon instance and leaves stopped work to enqueueComputer', async () => {
    const { db, target, computerId } = await coordinatorFixture()
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","desiredEndedAt","createdAt","updatedAt")
       VALUES (2,1,1,1,'ended','close',2,1,1)`,
    )
    const paths: string[] = []
    const client = new DaemonClient({
      transport: transportFromFetch((async (input) => {
        const path = new URL(String(input)).pathname
        paths.push(path)
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'accepted', lastStatus: 'preparing', disposition: 'started' }
            : { status: 'accepted' },
        )
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    coordinator.recoverComputer(computerId)
    await until(() => paths.includes('/api/daemon/session/ensure'))
    await until(() => (coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size === 0)
    expect(paths).toEqual(['/api/daemon/session/ensure', '/api/daemon/session/eventsAvailable'])
    await coordinator.stop()
  })

  it('skips eventsAvailable when the Daemon reports no work (disposition=noop)', async () => {
    const { db, computerId } = await coordinatorFixture()
    const paths: string[] = []
    const client = new DaemonClient({
      transport: transportFromFetch((async (input) => {
        paths.push(new URL(String(input)).pathname)
        return Response.json({ status: 'accepted', lastStatus: 'idle', disposition: 'noop' })
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    coordinator.recoverComputer(computerId)
    await until(() => paths.includes('/api/daemon/session/ensure'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(paths).toEqual(['/api/daemon/session/ensure'])
    await coordinator.stop()
  })

  it('reconciles desired-ended work on startup and Computer registration', async () => {
    const { db, target, computerId } = await coordinatorFixture()
    await target.client.query(
      `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2`,
    )
    const paths: string[] = []
    const client = new DaemonClient({
      transport: transportFromFetch((async (input) => {
        paths.push(new URL(String(input)).pathname)
        return Response.json({ status: 'stopped' })
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))

    await coordinator.startup()
    await until(() => paths.length === 1)
    expect(paths).toEqual(['/api/daemon/session/stop'])

    coordinator.enqueueComputer(computerId)
    await until(() => paths.length === 2)
    expect(paths).toEqual(['/api/daemon/session/stop', '/api/daemon/session/stop'])
  })

  it('serializes dirty desired changes so an old ensure cannot revive an ended session', async () => {
    const { db, target, sessionId } = await coordinatorFixture()
    const paths: string[] = []
    let release!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const client = new DaemonClient({
      timeoutMs: 500,
      transport: transportFromFetch((async (input) => {
        const path = new URL(String(input)).pathname
        paths.push(path)
        if (path.endsWith('/ensure')) {
          await blocked
          return Response.json({
            status: 'accepted',
            lastStatus: 'preparing',
            disposition: 'started',
          })
        }
        return Response.json(
          path.endsWith('/stop') ? { status: 'stopped' } : { status: 'accepted' },
        )
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    coordinator.enqueueSession(sessionId)
    await until(() => paths.includes('/api/daemon/session/ensure'))
    await target.client.query(
      `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2 WHERE "id"=$1`,
      [sessionId],
    )
    coordinator.enqueueSession(sessionId)
    expect(paths).toEqual(['/api/daemon/session/ensure'])
    release()
    await until(() => paths.includes('/api/daemon/session/stop'))
    expect(paths).toEqual([
      '/api/daemon/session/ensure',
      '/api/daemon/session/eventsAvailable',
      '/api/daemon/session/stop',
    ])
    await coordinator.stop()
  })

  it('retries a lost response idempotently without creating another session', async () => {
    const { db, target, sessionId } = await coordinatorFixture()
    let ensureCalls = 0
    const client = new DaemonClient({
      timeoutMs: 50,
      transport: transportFromFetch((async (input) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/ensure') && ++ensureCalls === 1) throw new Error('response lost')
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'already_exists', lastStatus: 'idle', disposition: 'started' }
            : { status: 'accepted' },
        )
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    coordinator.enqueueSession(sessionId)
    await until(() => ensureCalls === 2)
    await until(() => (coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size === 0)
    expect(
      await target.one<{ count: number }>('SELECT count(*)::int AS count FROM "sessions"'),
    ).toEqual({ count: 1 })
    expect(ensureCalls).toBe(2)
    await coordinator.stop()
  })

  it('applies injected jitter and resets backoff after a successful retry', async () => {
    const { db, sessionId } = await coordinatorFixture()
    const calls: string[] = []
    let releaseEvents!: () => void
    const eventsBlocked = new Promise<void>((resolve) => (releaseEvents = resolve))
    const client = new DaemonClient({
      timeoutMs: 10_000,
      transport: transportFromFetch((async (input) => {
        const path = new URL(String(input)).pathname
        calls.push(path)
        if (calls.length === 1 || calls.length === 4) throw new Error('offline')
        if (path.endsWith('/eventsAvailable')) await eventsBlocked
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'accepted', lastStatus: 'preparing', disposition: 'started' }
            : { status: 'accepted' },
        )
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 10, 100, () => 0.5))
    coordinator.enqueueSession(sessionId)
    await until(() => calls.length >= 3)
    expect(calls.slice(0, 3)).toEqual([
      '/api/daemon/session/ensure',
      '/api/daemon/session/ensure',
      '/api/daemon/session/eventsAvailable',
    ])
    coordinator.enqueueSession(sessionId)
    releaseEvents()
    await until(() => calls.length >= 6)
    expect(calls.slice(3, 6)).toEqual([
      '/api/daemon/session/ensure',
      '/api/daemon/session/ensure',
      '/api/daemon/session/eventsAvailable',
    ])
    await coordinator.stop()
  })

  it('does not rebuild deleted-computer stop work after restart', async () => {
    const { db, target, computerId } = await coordinatorFixture()
    await target.client.query(
      `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='computer_deleted',"desiredEndedAt"=2;
       UPDATE "computers" SET "deletedAt"=2`,
    )
    let calls = 0
    const client = new DaemonClient({
      transport: transportFromFetch((async () => {
        calls++
        throw new Error('offline')
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    await coordinator.startup()
    coordinator.enqueueComputer(computerId)
    await until(() => calls > 0)
    expect(calls).toBeGreaterThan(0)
    await coordinator.stop()
    calls = 0
    const restarted = trackCoordinator(new SessionCoordinator(db, client, 5, 5))
    await restarted.startup()
    expect(calls).toBe(0)
    await restarted.stop()
  })

  it('does not repeat stop after an ended Session is already confirmed absent', async () => {
    const { db, target } = await coordinatorFixture()
    await target.client.query(
      `UPDATE "sessions" SET "desiredState"='ended',"desiredReason"='close',"desiredEndedAt"=2,"lastStatus"='ended'`,
    )
    let calls = 0
    const client = new DaemonClient({
      transport: transportFromFetch((async () => {
        calls++
        return Response.json({ status: 'already_stopped' })
      }) as typeof fetch),
    })
    const coordinator = trackCoordinator(new SessionCoordinator(db, client, 5, 5))

    await coordinator.startup()
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(calls).toBe(0)
    await coordinator.stop()
  })
})

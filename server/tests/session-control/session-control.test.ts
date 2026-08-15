import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonClient, DaemonClientError } from '../../src/daemon-client.js'
import { openDatabase } from '../../src/db/database.js'
import { SessionCoordinator } from '../../src/session-coordinator.js'
import { planSessionTarget } from '../../src/session-planner.js'

const servers: Server[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function fake(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('address')
  return `http://127.0.0.1:${address.port}`
}

describe('typed daemon client', () => {
  it('sends the fixed ensure path/body and validates the response', async () => {
    const seen: { url?: string; body?: unknown } = {}
    const endpoint = await fake(async (req, res) => {
      seen.url = req.url
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      seen.body = JSON.parse(Buffer.concat(chunks).toString())
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ status: 'accepted', lastStatus: 'preparing' }))
    })
    const result = await new DaemonClient({ timeoutMs: 100 }).ensure(
      endpoint,
      {
        sessionId: 's1',
        taskId: 't1',
        agentId: 'a1',
      },
      'rid',
    )
    expect(seen).toEqual({
      url: '/api/daemon/session/ensure',
      body: { sessionId: 's1', taskId: 't1', agentId: 'a1' },
    })
    expect(result.status).toBe('accepted')
  })

  it('allows a longer deadline for a known long transient operation', async () => {
    const delayed = await fake((_req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true}')
      }, 30)
    })
    await expect(
      new DaemonClient({ timeoutMs: 10 }).transient(
        delayed,
        'pullRequest/merge',
        {},
        z.object({ ok: z.literal(true) }).strict(),
        'rid',
        undefined,
        100,
      ),
    ).resolves.toEqual({ ok: true })
  })

  it('maps timeout and malformed success without guessing', async () => {
    const slow = await fake((_req, _res) => {})
    await expect(
      new DaemonClient({ timeoutMs: 10 }).health(slow, 'c1', 'rid'),
    ).rejects.toMatchObject({ code: 'DaemonTimeout' })
    const malformed = await fake((_req, res) => res.end('{}'))
    await expect(
      new DaemonClient({ timeoutMs: 100 }).health(malformed, 'c1', 'rid'),
    ).rejects.toBeInstanceOf(DaemonClientError)
  })
})

describe('session target planner', () => {
  it('creates, ends and recreates sessions without reviving history', () => {
    const root = mkdtempSync(join(tmpdir(), 'planner-'))
    roots.push(root)
    const db = openDatabase(join(root, 'db.sqlite')).sqlite
    db.exec(`
      INSERT INTO computers VALUES('c1','C',NULL,NULL,1,1);
      INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r1','git','x',1,1);
      INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a1','c1','claude',1,1);
      INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,createdAt,updatedAt) VALUES('t1',1,'r1','T','','open','["a1"]',1,1);
    `)
    const first = planSessionTarget(db, 't1', 10)
    expect(first.ensure).toHaveLength(1)
    db.prepare("UPDATE tasks SET status='closed',closedAt=20 WHERE id='t1'").run()
    planSessionTarget(db, 't1', 20, { endReason: 'task_lifecycle' })
    db.prepare("UPDATE tasks SET status='open',closedAt=NULL WHERE id='t1'").run()
    const second = planSessionTarget(db, 't1', 30)
    expect(second.ensure[0]?.sessionId).not.toBe(first.ensure[0]?.sessionId)
    expect(
      db
        .prepare("SELECT count(*) n FROM sessions WHERE taskId='t1' AND desiredState='active'")
        .get(),
    ).toEqual({ n: 1 })
  })
})

type CoordinatorFixture = {
  db: Database.Database
  sessionId: string
  computerId: string
}
function coordinatorFixture(): CoordinatorFixture {
  const root = mkdtempSync(join(tmpdir(), 'coordinator-'))
  roots.push(root)
  const db = openDatabase(join(root, 'db.sqlite')).sqlite
  db.exec(`
    INSERT INTO computers VALUES('c1','C','http://daemon.test',NULL,1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r1','git','x',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a1','c1','claude',1,1);
    INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,createdAt,updatedAt) VALUES('t1',1,'r1','T','','open','["a1"]',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('s1','t1','a1','c1','active',1,1);
  `)
  return { db, sessionId: 's1', computerId: 'c1' }
}
async function until(check: () => boolean, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

describe('session coordinator reconciliation', () => {
  it('aborts a blocked request on stop, waits for release, and never retries', async () => {
    const { db, sessionId } = coordinatorFixture()
    let calls = 0
    let aborted = false
    const client = new DaemonClient({
      timeoutMs: 10_000,
      fetch: (async (_input, init) => {
        calls++
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        })
      }) as typeof fetch,
    })
    const coordinator = new SessionCoordinator(db, client, 5, 5)
    coordinator.enqueueSession(sessionId)
    await until(() => calls === 1)
    await coordinator.stop()
    expect(aborted).toBe(true)
    expect((coordinator as unknown as { jobs: Map<string, unknown> }).jobs.size).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(1)
    coordinator.enqueueSession(sessionId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toBe(1)
  })

  it('rebuilds active work on startup and clears a failed job after recovery', async () => {
    const { db } = coordinatorFixture()
    let online = false
    const paths: string[] = []
    const client = new DaemonClient({
      timeoutMs: 50,
      fetch: (async (input) => {
        paths.push(new URL(String(input)).pathname)
        if (!online) throw new Error('offline')
        const path = new URL(String(input)).pathname
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'accepted', lastStatus: 'preparing' }
            : { status: 'accepted' },
        )
      }) as typeof fetch,
    })
    const coordinator = new SessionCoordinator(db, client, 5, 5)
    coordinator.startup()
    await until(() => paths.length >= 1)
    online = true
    await until(() => paths.includes('/api/daemon/session/eventsAvailable'))
    const settled = paths.length
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(paths).toHaveLength(settled)
    await coordinator.stop()
  })

  it('serializes dirty desired changes so an old ensure cannot revive an ended session', async () => {
    const { db, sessionId } = coordinatorFixture()
    const paths: string[] = []
    let release!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const client = new DaemonClient({
      timeoutMs: 500,
      fetch: (async (input) => {
        const path = new URL(String(input)).pathname
        paths.push(path)
        if (path.endsWith('/ensure')) {
          await blocked
          return Response.json({ status: 'accepted', lastStatus: 'preparing' })
        }
        return Response.json(
          path.endsWith('/stop') ? { status: 'stopped' } : { status: 'accepted' },
        )
      }) as typeof fetch,
    })
    const coordinator = new SessionCoordinator(db, client, 5, 5)
    coordinator.enqueueSession(sessionId)
    await until(() => paths.includes('/api/daemon/session/ensure'))
    db.prepare(
      "UPDATE sessions SET desiredState='ended',desiredReason='close',desiredEndedAt=2 WHERE id=?",
    ).run(sessionId)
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
    const { db, sessionId } = coordinatorFixture()
    let ensureCalls = 0
    const client = new DaemonClient({
      timeoutMs: 50,
      fetch: (async (input) => {
        const path = new URL(String(input)).pathname
        if (path.endsWith('/ensure') && ++ensureCalls === 1) throw new Error('response lost')
        return Response.json(
          path.endsWith('/ensure')
            ? { status: 'already_exists', lastStatus: 'idle' }
            : { status: 'accepted' },
        )
      }) as typeof fetch,
    })
    const coordinator = new SessionCoordinator(db, client, 5, 5)
    coordinator.enqueueSession(sessionId)
    await until(() => ensureCalls === 2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(db.prepare('SELECT count(*) count FROM sessions').get()).toEqual({ count: 1 })
    expect(ensureCalls).toBe(2)
    await coordinator.stop()
  })

  it('applies injected jitter and resets backoff after a successful retry', async () => {
    vi.useFakeTimers()
    try {
      const { db, sessionId } = coordinatorFixture()
      const calls: string[] = []
      let releaseEvents!: () => void
      const eventsBlocked = new Promise<void>((resolve) => (releaseEvents = resolve))
      const client = new DaemonClient({
        timeoutMs: 10_000,
        fetch: (async (input) => {
          const path = new URL(String(input)).pathname
          calls.push(path)
          if (calls.length === 1 || calls.length === 4) throw new Error('offline')
          if (path.endsWith('/eventsAvailable')) await eventsBlocked
          return Response.json(
            path.endsWith('/ensure')
              ? { status: 'accepted', lastStatus: 'preparing' }
              : { status: 'accepted' },
          )
        }) as typeof fetch,
      })
      const coordinator = new SessionCoordinator(db, client, 10, 100, () => 0.5)
      coordinator.enqueueSession(sessionId)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(10)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toEqual([
        '/api/daemon/session/ensure',
        '/api/daemon/session/ensure',
        '/api/daemon/session/eventsAvailable',
      ])
      coordinator.enqueueSession(sessionId)
      releaseEvents()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toHaveLength(4)
      await vi.advanceTimersByTimeAsync(10)
      expect(calls).toHaveLength(4)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(6)
      await coordinator.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not rebuild deleted-computer stop work after restart', async () => {
    const { db, computerId } = coordinatorFixture()
    db.exec(
      "UPDATE sessions SET desiredState='ended',desiredReason='computer_deleted',desiredEndedAt=2; UPDATE computers SET deletedAt=2",
    )
    let calls = 0
    const client = new DaemonClient({
      fetch: (async () => {
        calls++
        throw new Error('offline')
      }) as typeof fetch,
    })
    const coordinator = new SessionCoordinator(db, client, 5, 5)
    coordinator.startup()
    coordinator.enqueueComputer(computerId)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBeGreaterThan(0)
    await coordinator.stop()
    calls = 0
    const restarted = new SessionCoordinator(db, client, 5, 5)
    restarted.startup()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toBe(0)
    await restarted.stop()
  })
})

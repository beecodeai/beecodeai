import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Cleaner, DEFAULT_TASK_TTL_SECONDS } from '../../src/cleaner.js'
import { DaemonClient } from '../../src/daemon-client.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string,
  attachments: string,
  db: ServerDatabase,
  daemonA: Server,
  daemonB: Server,
  endpointA: string,
  endpointB: string
let target: OpenTestDatabase
let failB = true
const calls: string[] = []
const tokenA = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const tokenB = '2.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
async function waitFor(predicate: () => boolean, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not met before timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function fake(name: string): Promise<{ server: Server; endpoint: string }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    calls.push(`${name}:${req.url}:${body.taskId}`)
    if (name === 'b' && failB) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'ComputerOffline', message: 'offline' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'cleaned' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error()
  return { server, endpoint: `http://127.0.0.1:${address.port}` }
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cleaner-'))
  attachments = join(root, 'attachments')
  mkdirSync(join(attachments, '20260813'), { recursive: true })
  calls.length = 0
  failB = true
  const a = await fake(1)
  const b = await fake('b')
  daemonA = a.server
  daemonB = b.server
  endpointA = a.endpoint
  endpointB = b.endpoint
  target = await openTestDatabase('cleaner')
  db = target.database
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","daemonEndpoint","computerToken","createdAt","updatedAt") VALUES (1,1,'A',$1,$3,1,1),(2,1,'B',$2,$4,1,1)`,
    [endpointA, endpointB, tokenA, tokenB],
  )
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","memoryPoolId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,1,'claude',1,1),(2,'Agent 2',2,2,'claude',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/x/y.git',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","closedAt","relatedIds","createdAt","updatedAt") VALUES (1,1,'Old','closed',10,'[2]'::jsonb,1,1),(2,1,'Keep','open',NULL,'[1]'::jsonb,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","desiredEndedAt","createdAt","updatedAt") VALUES (1,1,1,1,'ended','close',10,1,1),(2,1,2,2,'ended','close',10,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt","content") VALUES (1,'comment','human',1,'x')`,
  )
  await target.client.query(
    `INSERT INTO "attachments" ("id","taskId","filename","extension","sizeBytes","createdAt") VALUES ('0198a123-4567-7890-abcd-ef0123456789',1,'x.txt','txt',1,1)`,
  )
  writeFileSync(join(attachments, '20260813/x.txt'), 'x')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await new Promise<void>((resolve) => daemonA.close(() => resolve()))
  await new Promise<void>((resolve) => daemonB.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
function cleaner() {
  return new Cleaner(
    db.orm,
    new DaemonClient({ timeoutMs: 100, transport: createTestDaemonTransport(db) }),
    {
      ttlSeconds: 1,
      now: () => 2_000,
    },
  )
}
async function expectCentralDataPreserved() {
  expect(
    await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "tasks" WHERE "id"=1'),
  ).toEqual({ n: 1 })
  expect(
    await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "sessions" WHERE "taskId"=1'),
  ).toEqual({ n: 2 })
  expect(await target.one('SELECT "relatedIds" FROM "tasks" WHERE "id"=2')).toEqual({
    relatedIds: [1],
  })
  expect(
    await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=1'),
  ).toEqual({ n: 1 })
  expect(await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "attachments"')).toEqual({
    n: 1,
  })
  expect(existsSync(join(attachments, '20260813/x.txt'))).toBe(true)
}

it('defaults the Task TTL to 3 days in seconds', () => {
  expect(DEFAULT_TASK_TTL_SECONDS).toBe(259200)
})

it('treats the TTL as seconds: a Task closed inside the window is never cleaned', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","closedAt","relatedIds","createdAt","updatedAt") VALUES (3,1,'Recent','closed',1500,'[]'::jsonb,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","desiredEndedAt","createdAt","updatedAt") VALUES (3,3,1,1,'ended','close',1500,1,1)`,
  )
  await cleaner().tick()
  // now=2000ms, ttl=1s => cutoff=1000ms; task 1 (closedAt=10) is cleaned, task 3 (closedAt=1500) is not.
  expect(calls).toEqual(['1:/api/daemon/task/cleanup:1', 'b:/api/daemon/task/cleanup:1'])
})

it('asks every involved Computer to clean the Task and never mutates central data', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await cleaner().tick()
  expect(calls).toEqual([`1:/api/daemon/task/cleanup:1`, `b:/api/daemon/task/cleanup:1`])
  expect(errors).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
    component: 'cleaner',
    taskId: 1,
    computerId: 2,
    phase: 'remote',
  })
  await expectCentralDataPreserved()
})

it('retries idempotent Task cleanup on later ticks while preserving all central data', async () => {
  failB = false
  const instance = cleaner()
  await instance.tick()
  await instance.tick()
  expect(calls).toEqual([
    `1:/api/daemon/task/cleanup:1`,
    `b:/api/daemon/task/cleanup:1`,
    `1:/api/daemon/task/cleanup:1`,
    `b:/api/daemon/task/cleanup:1`,
  ])
  await expectCentralDataPreserved()
})

it('aborts and drains an in-flight remote cleanup when stopped without central side effects', async () => {
  failB = false
  await new Promise<void>((resolve) => daemonA.close(() => resolve()))
  let requestStarted = false
  let requestClosed = false
  daemonA = createServer((req) => {
    requestStarted = true
    req.on('close', () => {
      requestClosed = true
    })
  })
  await new Promise<void>((resolve) => daemonA.listen(0, '127.0.0.1', resolve))
  const address = daemonA.address()
  if (!address || typeof address === 'string') throw new Error('missing daemon address')
  endpointA = `http://127.0.0.1:${address.port}`
  await target.client.query('UPDATE "computers" SET "daemonEndpoint"=$1 WHERE "id"=1', [endpointA])
  const instance = cleaner()
  const tick = instance.tick()
  await waitFor(() => requestStarted)
  await instance.stop()
  await tick
  await waitFor(() => requestClosed)
  expect(requestClosed).toBe(true)
  await expectCentralDataPreserved()
})

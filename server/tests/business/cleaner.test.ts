import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Cleaner } from '../../src/cleaner.js'
import { DaemonClient } from '../../src/daemon-client.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'

let root: string,
  attachments: string,
  db: ServerDatabase,
  daemonA: Server,
  daemonB: Server,
  endpointA: string,
  endpointB: string
let failB = true
const calls: string[] = []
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
  const a = await fake('a')
  const b = await fake('b')
  daemonA = a.server
  daemonB = b.server
  endpointA = a.endpoint
  endpointB = b.endpoint
  db = openDatabase(join(root, 'server.db'))
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('ca','A','${endpointA}',1,1),('cb','B','${endpointB}',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','ca','claude',1,1),('b','cb','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://github.com/x/y.git',1,1);
    INSERT INTO tasks(id,repoId,title,status,closedAt,relatedIds,createdAt,updatedAt) VALUES(1,'r','Old','closed',10,'[2]',1,1),(2,'r','Keep','open',NULL,'[1]',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,desiredReason,desiredEndedAt,createdAt,updatedAt) VALUES('sa',1,'a','ca','ended','close',10,1,1),('sb',1,'b','cb','ended','close',10,1,1);
    INSERT INTO taskEvents(taskId,type,authorType,createdAt,content) VALUES(1,'comment','human',1,'x');
    INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt) VALUES('0198a123-4567-7890-abcd-ef0123456789',1,'x.txt','txt','text/plain',1,1);
  `)
  writeFileSync(join(attachments, '20260813/x.txt'), 'x')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await new Promise<void>((resolve) => daemonA.close(() => resolve()))
  await new Promise<void>((resolve) => daemonB.close(() => resolve()))
  db.close()
  rmSync(root, { recursive: true, force: true })
})
function cleaner() {
  return new Cleaner(db.sqlite, new DaemonClient({ timeoutMs: 100 }), {
    ttlMs: 100,
    now: () => 1000,
  })
}
function expectCentralDataPreserved() {
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM tasks WHERE id=1').get()).toEqual({
    n: 1,
  })
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE taskId=1').get()).toEqual({
    n: 2,
  })
  expect(db.sqlite.prepare('SELECT relatedIds FROM tasks WHERE id=2').get()).toEqual({
    relatedIds: '[1]',
  })
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM taskEvents WHERE taskId=1').get()).toEqual({
    n: 1,
  })
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 1 })
  expect(existsSync(join(attachments, '20260813/x.txt'))).toBe(true)
}

it('asks every involved Computer to clean the Task and never mutates central data', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await cleaner().tick()
  expect(calls).toEqual([`a:/api/daemon/task/cleanup:1`, `b:/api/daemon/task/cleanup:1`])
  expect(errors).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
    component: 'cleaner',
    taskId: 1,
    computerId: 'cb',
    phase: 'remote',
  })
  expectCentralDataPreserved()
})

it('retries idempotent Task cleanup on later ticks while preserving all central data', async () => {
  failB = false
  const instance = cleaner()
  await instance.tick()
  await instance.tick()
  expect(calls).toEqual([
    `a:/api/daemon/task/cleanup:1`,
    `b:/api/daemon/task/cleanup:1`,
    `a:/api/daemon/task/cleanup:1`,
    `b:/api/daemon/task/cleanup:1`,
  ])
  expectCentralDataPreserved()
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
  await new Promise<void>((resolve) =>
    daemonA.listen(new URL(endpointA).port, '127.0.0.1', resolve),
  )
  const instance = cleaner()
  const tick = instance.tick()
  while (!requestStarted) await new Promise((resolve) => setTimeout(resolve, 1))
  await instance.stop()
  await tick
  expect(requestClosed).toBe(true)
  expectCentralDataPreserved()
})

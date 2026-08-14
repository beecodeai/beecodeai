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
    calls.push(`${name}:${req.url}:${body.sessionId}`)
    if (name === 'b' && failB) {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'ComputerOffline', message: 'offline' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'cleaned' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw new Error()
  return { server, endpoint: `http://127.0.0.1:${a.port}` }
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'cleaner-'))
  attachments = join(root, 'attachments')
  mkdirSync(join(attachments, '20260813'), { recursive: true })
  calls.length = 0
  failB = true
  const a = await fake('a'),
    b = await fake('b')
  daemonA = a.server
  daemonB = b.server
  endpointA = a.endpoint
  endpointB = b.endpoint
  db = openDatabase(join(root, 'server.db'))
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('ca','A','${endpointA}',1,1),('cb','B','${endpointB}',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','ca','claude',1,1),('b','cb','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://github.com/x/y.git',1,1);
    INSERT INTO tasks(id,num,repoId,title,status,closedAt,relatedIds,createdAt,updatedAt) VALUES('old',1,'r','Old','closed',10,'["keep"]',1,1),('keep',2,'r','Keep','open',NULL,'["old"]',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,desiredReason,desiredEndedAt,createdAt,updatedAt) VALUES('sa','old','a','ca','ended','close',10,1,1),('sb','old','b','cb','ended','close',10,1,1);
    INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('old','comment','human',1,'{"content":"x"}');
    INSERT INTO attachments(id,taskId,ownerKind,ownerId,filename,mediaType,sizeBytes,contentRef,status,createdAt,updatedAt) VALUES('at','old','task','old','x.txt','text/plain',1,'20260813/x.txt','ready',1,1);
  `)
  writeFileSync(join(attachments, '20260813/x.txt'), 'x')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await new Promise<void>((r) => daemonA.close(() => r()))
  await new Promise<void>((r) => daemonB.close(() => r()))
  db.close()
  rmSync(root, { recursive: true, force: true })
})
function cleaner() {
  return new Cleaner(db.sqlite, new DaemonClient({ timeoutMs: 100 }), {
    attachmentDir: attachments,
    ttlMs: 100,
    now: () => 1000,
  })
}

it('keeps all central records and bytes when any remote cleanup fails', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await cleaner().tick()
  expect(calls).toEqual([`a:/api/daemon/session/cleanup:sa`, `b:/api/daemon/session/cleanup:sb`])
  expect(errors).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
    component: 'cleaner',
    phase: 'remote',
    code: 'DaemonRpcError',
    message: 'offline',
  })
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='old'").get()).toEqual({
    n: 1,
  })
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE taskId='old'").get()).toEqual({
    n: 2,
  })
  expect(existsSync(join(attachments, '20260813/x.txt'))).toBe(true)
})

it('after every remote confirms, atomically removes Task records, unlinks relations and removes bytes', async () => {
  failB = false
  const c = cleaner()
  await c.tick()
  await c.tick()
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='old'").get()).toEqual({
    n: 0,
  })
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM sessions WHERE taskId='old'").get()).toEqual({
    n: 0,
  })
  expect(db.sqlite.prepare("SELECT relatedIds FROM tasks WHERE id='keep'").get()).toEqual({
    relatedIds: '[]',
  })
  expect(
    db.sqlite
      .prepare("SELECT type,payload FROM taskEvents WHERE taskId='keep' ORDER BY id DESC LIMIT 1")
      .get(),
  ).toEqual({
    type: 'tasks_linked',
    payload: JSON.stringify({ relatedTaskId: 'old', linked: false }),
  })
  expect(existsSync(join(attachments, '20260813/x.txt'))).toBe(false)
})

it('retries orphan bytes left after metadata deletion without accepting user paths', async () => {
  db.sqlite.prepare("DELETE FROM attachments WHERE id='at'").run()
  writeFileSync(join(attachments, '20260813/orphan.txt'), 'x')
  await cleaner().scanOrphans()
  expect(existsSync(join(attachments, '20260813/orphan.txt'))).toBe(false)
})

it('aborts and drains an in-flight remote cleanup when stopped', async () => {
  failB = false
  await new Promise<void>((r) => daemonA.close(() => r()))
  let requestStarted = false
  let requestClosed = false
  daemonA = createServer((req) => {
    requestStarted = true
    req.on('close', () => {
      requestClosed = true
    })
  })
  await new Promise<void>((r) => daemonA.listen(new URL(endpointA).port, '127.0.0.1', r))
  const c = cleaner()
  const tick = c.tick()
  while (!requestStarted) await new Promise((r) => setTimeout(r, 1))
  await c.stop()
  await tick
  expect(requestClosed).toBe(true)
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id='old'").get()).toEqual({
    n: 1,
  })
})

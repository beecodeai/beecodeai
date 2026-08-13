import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, db: ServerDatabase, server: Server, base: string, deps: ServerDependencies
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ingress-'))
  db = openDatabase(join(root, 'db'))
  deps = createServerDependencies(db, {
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' })))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw 0
  base = `http://127.0.0.1:${a.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  await deps.coordinator.stop()
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, body: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
function fixture() {
  db.sqlite.exec(
    `INSERT INTO computers VALUES('c','C','http://127.0.0.1:1',NULL,1,1);INSERT INTO model_providers VALUES('p','{"API_KEY":"provider-canary"}',NULL,1,1);INSERT INTO credentials VALUES('cred','Cred','','','TOKEN=credential-canary',1,1);INSERT INTO credentials VALUES('referenced-only','Referenced','','','TOKEN=referenced-canary',1,1);INSERT INTO credential_files(credential_id,name,content,content_encoding,size_bytes,created_at,updated_at) VALUES('cred','key','file-canary','utf8',11,1,1);INSERT INTO agents VALUES('a','c','Agent','Desc','p','claude','','deliver',NULL,1,1);INSERT INTO repos VALUES('r','local_path','c',NULL,NULL,'/canonical/path','Repo',NULL,0,NULL,NULL,'["cred"]',1,1);INSERT INTO repos VALUES('rr','git',NULL,'git:x',NULL,NULL,NULL,NULL,0,NULL,NULL,'["referenced-only"]',1,1);INSERT INTO tasks VALUES('t',1,'r','Task','Description','open','["a"]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','["rr"]',0,NULL);INSERT INTO tasks VALUES('other',2,'r','Other','','open','[]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','[]',0,NULL);INSERT INTO sessions VALUES('s','t','a','c','active',NULL,NULL,NULL,1,1,NULL);INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES('t','comment',NULL,'human',NULL,1,'{"content":"one"}');UPDATE tasks SET last_event_id=last_insert_rowid() WHERE id='t';INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES('other','comment',NULL,'human',NULL,2,'{"content":"SECRET OTHER"}');UPDATE tasks SET last_event_id=last_insert_rowid() WHERE id='other';INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES('t','comment',NULL,'human',NULL,3,'{"content":"two"}');UPDATE tasks SET last_event_id=last_insert_rowid() WHERE id='t';`,
  )
}
describe('daemon ingress', () => {
  it('filters catch-up by task and paginates to a watermark', async () => {
    fixture()
    const first = await rpc('daemon/session/task-events-catch-up', {
      session_id: 's',
      after_event_id: 0,
      limit: 1,
    })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({ has_more: true, read_through_event_id: 3 })
    expect(JSON.stringify(first.body)).not.toContain('SECRET OTHER')
    const events = first.body.events as Array<{ id: number; task_id: string }>
    expect(events).toHaveLength(1)
    expect(events[0]?.task_id).toBe('t')
    const second = await rpc('daemon/session/task-events-catch-up', {
      session_id: 's',
      after_event_id: events[0]?.id ?? 0,
      limit: 10,
    })
    expect(second.body).toMatchObject({ has_more: false })
    expect(second.body.events).toHaveLength(1)
  })
  it('separates context from scoped materialized secrets', async () => {
    fixture()
    const context = await rpc('daemon/execution-context/get', { session_id: 's' })
    const text = JSON.stringify(context.body)
    expect(context.response.status).toBe(200)
    expect(text).toContain('/canonical/path')
    expect(text).not.toContain('provider-canary')
    expect(text).not.toContain('credential-canary')
    expect(text).not.toContain('daemon_endpoint')
    expect(
      (await rpc('daemon/credential/materialize', { session_id: 's', credential_id: 'cred' })).body,
    ).toMatchObject({ env_text: 'TOKEN=credential-canary' })
    expect(
      (await rpc('daemon/provider/materialize', { session_id: 's', provider_id: 'p' })).body,
    ).toMatchObject({ env: { API_KEY: 'provider-canary' } })
    expect(
      (
        await rpc('daemon/credential/materialize', {
          session_id: 's',
          credential_id: 'referenced-only',
        })
      ).body,
    ).toMatchObject({ env_text: 'TOKEN=referenced-canary' })
  })
  it('uploads and downloads exact session-task bytes', async () => {
    fixture()
    const bytes = new Uint8Array([0, 255, 1, 2, 3])
    const form = new FormData()
    form.set('session_id', 's')
    form.set('metadata', JSON.stringify({ filename: '测试.bin', media_type: 'application/x-test' }))
    form.set('file', new File([bytes], 'ignored'))
    const u = await fetch(`${base}/api/daemon/attachment/upload`, { method: 'POST', body: form })
    expect(u.status).toBe(200)
    const uploaded = (await u.json()) as Record<string, unknown>
    const d = await fetch(`${base}/api/daemon/attachment/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 's', attachment_ref: uploaded.attachment_ref }),
    })
    expect(d.status).toBe(200)
    expect(d.headers.get('content-type')).toBe('application/x-test')
    expect(d.headers.get('content-length')).toBe(String(bytes.length))
    expect(
      createHash('sha256')
        .update(Buffer.from(await d.arrayBuffer()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(bytes).digest('hex'))
  })
})

it('serializes status-changed pulls and leaves projection unchanged on malformed responses', async () => {
  fixture()
  let mode: 'valid' | 'malformed' = 'valid'
  let pulls = 0
  const fake = createServer(async (req, res) => {
    for await (const _ of req) void _
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/session/status')) {
      pulls++
      res.end(
        mode === 'valid'
          ? JSON.stringify({
              sessions: [{ session_id: 's', runtime_present: true, last_status: 'turn_running' }],
            })
          : JSON.stringify({ sessions: [{ session_id: 's', last_status: 'bogus' }] }),
      )
    } else res.end(JSON.stringify({ ok: true, computer_id: 'c' }))
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const address = fake.address()
  if (!address || typeof address === 'string') throw new Error('missing fake address')
  db.sqlite
    .prepare('UPDATE computers SET daemon_endpoint=? WHERE id=?')
    .run(`http://127.0.0.1:${address.port}`, 'c')
  const published: unknown[] = []
  const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))
  const changed = await rpc('daemon/session/status-changed', { session_id: 's' })
  expect(changed.response.status).toBe(200)
  expect(db.sqlite.prepare('SELECT last_status FROM sessions WHERE id=?').get('s')).toEqual({
    last_status: 'turn_running',
  })
  expect(published).toHaveLength(1)
  mode = 'malformed'
  const before = db.sqlite
    .prepare('SELECT last_status,last_status_at FROM sessions WHERE id=?')
    .get('s')
  const failed = await rpc('daemon/session/status-changed', { session_id: 's' })
  expect(failed.response.status).toBe(502)
  expect(
    db.sqlite.prepare('SELECT last_status,last_status_at FROM sessions WHERE id=?').get('s'),
  ).toEqual(before)
  expect(published).toHaveLength(1)
  expect(pulls).toBe(2)
  unsubscribe()
  await new Promise<void>((resolve) => fake.close(() => resolve()))
})

it('fails closed on unreferenced assets and redacts materialized secrets from logs', async () => {
  fixture()
  db.sqlite.exec("INSERT INTO credentials VALUES('foreign','Foreign','','','DO_NOT_LOG',1,1)")
  const lines: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  try {
    const denied = await rpc('daemon/credential/materialize', {
      session_id: 's',
      credential_id: 'foreign',
    })
    expect(denied.response.status).toBe(403)
    await rpc('daemon/credential/materialize', { session_id: 's', credential_id: 'cred' })
    await rpc('daemon/provider/materialize', { session_id: 's', provider_id: 'p' })
  } finally {
    console.log = original
  }
  const output = lines.join('\n')
  expect(output).not.toContain('credential-canary')
  expect(output).not.toContain('provider-canary')
  expect(output).not.toContain('file-canary')
})

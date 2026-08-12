import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DaemonClient, DaemonClientError } from '../../src/daemon-client.js'
import { openDatabase } from '../../src/db/database.js'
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
      res.end(JSON.stringify({ status: 'accepted', last_status: 'preparing' }))
    })
    const result = await new DaemonClient({ timeoutMs: 100 }).ensure(
      endpoint,
      {
        session_id: 's1',
        task_id: 't1',
        agent_id: 'a1',
      },
      'rid',
    )
    expect(seen).toEqual({
      url: '/api/daemon/session/ensure',
      body: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
    })
    expect(result.status).toBe('accepted')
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
      INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r1','git','x',1,1);
      INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a1','c1','claude',1,1);
      INSERT INTO tasks(id,num,repo_id,title,description,status,agent_ids,created_at,updated_at) VALUES('t1',1,'r1','T','','open','["a1"]',1,1);
    `)
    const first = planSessionTarget(db, 't1', 10)
    expect(first.ensure).toHaveLength(1)
    db.prepare("UPDATE tasks SET status='closed',closed_at=20 WHERE id='t1'").run()
    planSessionTarget(db, 't1', 20, { endReason: 'task_lifecycle' })
    db.prepare("UPDATE tasks SET status='open',closed_at=NULL WHERE id='t1'").run()
    const second = planSessionTarget(db, 't1', 30)
    expect(second.ensure[0]?.session_id).not.toBe(first.ensure[0]?.session_id)
    expect(
      db
        .prepare("SELECT count(*) n FROM sessions WHERE task_id='t1' AND desired_state='active'")
        .get(),
    ).toEqual({ n: 1 })
  })
})

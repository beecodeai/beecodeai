import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase } from '../../src/db/database.js'
import { inspectCanonicalSchema } from '../../src/db/schema-introspection.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})
const dbPath = () => join(mkdtempSync(join(tmpdir(), 'server-kernel-')), 'server.db')
async function startHttp(
  buildId: string | undefined = '20260816051456-6a335a4155d9',
): Promise<string> {
  const db = openDatabase(dbPath())
  const deps = createServerDependencies(db, { publicUrl: 'http://127.0.0.1' })
  const app = buildApp({ deps, router: createRouter(), buildId })
  const server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    server.close()
    db.close()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  return `http://127.0.0.1:${address.port}`
}

describe('minimal HTTP kernel', () => {
  it('only exposes flat POST server/health', async () => {
    const base = await startHttp()
    const health = await fetch(`${base}/api/server/health`, {
      method: 'POST',
      headers: { 'x-request-id': 'rid' },
      body: '{}',
    })
    expect(health.status).toBe(200)
    expect(health.headers.get('x-request-id')).toBe('rid')
    expect(await health.json()).toEqual({
      service: 'beecodeai-server',
      ready: true,
      buildId: '20260816051456-6a335a4155d9',
    })
    for (const method of ['daemon/ping', 'daemon/info', 'runtimeWorker/attach']) {
      const response = await fetch(`${base}/api/${method}`, { method: 'POST', body: '{}' })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        code: 'MethodNotFound',
        message: `Method not found: ${method}`,
      })
    }
    expect((await fetch(`${base}/api/status`)).status).toBe(404)
    const wrongMethod = await fetch(`${base}/api/server/health`)
    expect(wrongMethod.status).toBe(405)
    expect(await wrongMethod.json()).toEqual({
      code: 'MethodNotAllowed',
      message: 'Method not allowed',
    })
  })

  it('omits buildId for a development build', async () => {
    const response = await fetch(`${await startHttp('')}/api/server/health`, {
      method: 'POST',
      body: '{}',
    })
    expect(await response.json()).toEqual({ service: 'beecodeai-server', ready: true })
  })

  it('allows Webapp cross-origin POST requests and their preflight', async () => {
    const base = await startHttp()
    const origin = 'http://127.0.0.1:9380'
    const preflight = await fetch(`${base}/api/server/health`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-request-id',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET,POST,OPTIONS')
    expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type,X-Request-Id')

    for (const body of ['{}', '{']) {
      const response = await fetch(`${base}/api/server/health`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-request-id': 'webapp-rid' },
        body,
      })
      expect(response.headers.get('access-control-allow-origin')).toBe('*')
    }
  })

  it('returns a flat parse error with no advisory fields', async () => {
    const response = await fetch(`${await startHttp()}/api/server/health`, {
      method: 'POST',
      body: '{',
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({ code: 'ParseError', message: 'JSON parse failed' })
    for (const field of ['error', 'server_time', 'retryable', 'receipt'])
      expect(body).not.toHaveProperty(field)
  })
})

describe('canonical database', () => {
  it('has only center tables and no execution fields', () => {
    const db = openDatabase(dbPath())
    cleanup.push(() => db.close())
    const schema = inspectCanonicalSchema(db.sqlite)
    expect(schema.tables).toEqual([
      '__server_migrations',
      'agents',
      'attachments',
      'collections',
      'computers',
      'credentialFiles',
      'credentials',
      'memories',
      'memoryReinforces',
      'modelProviders',
      'pullRequests',
      'repos',
      'sessions',
      'taskEvents',
      'tasks',
    ])
    expect(schema.columns.sessions).toEqual([
      'id',
      'taskId',
      'agentId',
      'computerId',
      'desiredState',
      'desiredReason',
      'lastStatus',
      'lastStatusAt',
      'createdAt',
      'updatedAt',
      'desiredEndedAt',
    ])
    expect(schema.columns.tasks).not.toContain('num')
    expect(schema.columns.computers).toContain('name')
    expect(schema.columns.agents).toContain('name')
    expect(schema.columns.modelProviders).toContain('name')
    expect(schema.columns.repos).toContain('name')
    expect(schema.ddl.join('\n')).not.toContain('idx_tasks_repo_num')
    for (const table of [
      'computers',
      'memories',
      'modelProviders',
      'credentials',
      'agents',
      'repos',
      'sessions',
    ])
      expect(schema.ddl.join('\n')).toContain(
        `CREATE TABLE ${table} (\n id INTEGER PRIMARY KEY AUTOINCREMENT`,
      )
    for (const [table, column] of [
      ['credentialFiles', 'credentialId'],
      ['agents', 'computerId'],
      ['agents', 'providerId'],
      ['memories', 'agentId'],
      ['memories', 'repoId'],
      ['memories', 'createdAgentId'],
      ['repos', 'computerId'],
      ['tasks', 'repoId'],
      ['taskEvents', 'taskId'],
      ['taskEvents', 'authorId'],
      ['sessions', 'id'],
      ['sessions', 'taskId'],
      ['sessions', 'agentId'],
      ['sessions', 'computerId'],
      ['attachments', 'taskId'],
      ['memories', 'createdTaskId'],
      ['memories', 'lastUsedTaskId'],
      ['memoryReinforces', 'memoryId'],
      ['memoryReinforces', 'taskId'],
    ] as const) {
      const info = db.sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{
        name: string
        type: string
      }>
      expect(info.find((item) => item.name === column)?.type).toBe('INTEGER')
    }
    const allColumns = Object.values(schema.columns).flat()
    for (const field of [
      'runtimeSessionId',
      'lastConsumedEventId',
      'workdir',
      'last_seen',
      'heartbeat',
      'command_id',
      'connection_id',
      'lease_id',
      'attempt_id',
      'message_body',
      'normalized_message',
    ])
      expect(allColumns).not.toContain(field)
    const ddl = schema.ddl.join('\n').toLowerCase()
    for (const phrase of [
      'create table stages',
      'create table commands',
      'create table command_receipts',
      'create table messages',
    ])
      expect(ddl).not.toContain(phrase)
  })

  it('enforces canonical constraints and immutable identities', () => {
    const database = openDatabase(dbPath())
    cleanup.push(() => database.close())
    const db = database.sqlite
    db.exec(`
      INSERT INTO computers(name,createdAt,updatedAt) VALUES('Computer',1,1);
      INSERT INTO modelProviders(name,env,createdAt,updatedAt) VALUES('Provider','{}',1,1);
      INSERT INTO credentials(name,createdAt,updatedAt) VALUES('Credential',1,1);
      INSERT INTO agents(computerId,name,providerId,runtimeType,createdAt,updatedAt) VALUES(1,'Agent',1,'claude',1,1);
      INSERT INTO repos(name,repoType,gitUrl,branch,credentialIds,createdAt,updatedAt) VALUES('Repo','git','git@example/repo.git','main','[1]',1,1);
      INSERT INTO tasks(id,repoId,title,status,agentIds,credentialIds,createdAt,updatedAt) VALUES(1,1,'Task','open','[1]','[1]',1,1);
      INSERT INTO sessions(taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(1,1,1,'active',1,1);
    `)
    db.prepare("INSERT INTO collections(name,createdAt,updatedAt) VALUES('Collection',1,1)").run()
    for (const statement of [
      "INSERT INTO computers(name,createdAt,updatedAt) VALUES('computer',1,1)",
      "INSERT INTO modelProviders(name,createdAt,updatedAt) VALUES('provider',1,1)",
      "INSERT INTO credentials(name,createdAt,updatedAt) VALUES('credential',1,1)",
      "INSERT INTO agents(computerId,name,runtimeType,createdAt,updatedAt) VALUES(1,'agent','claude',1,1)",
      "INSERT INTO repos(name,repoType,gitUrl,createdAt,updatedAt) VALUES('repo','git','git:y',1,1)",
      "INSERT INTO collections(name,createdAt,updatedAt) VALUES('collection',1,1)",
    ])
      expect(() => db.prepare(statement).run()).toThrow()
    expect(() =>
      db
        .prepare(
          "INSERT INTO agents(computerId,name,runtimeType,createdAt,updatedAt) VALUES(999,'Bad','claude',1,1)",
        )
        .run(),
    ).toThrow()
    expect(() =>
      db
        .prepare(
          "INSERT INTO agents(computerId,name,runtimeType,createdAt,updatedAt) VALUES(1,'Bad','unknown',1,1)",
        )
        .run(),
    ).toThrow()
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions(taskId,agentId,computerId,desiredState,desiredReason,createdAt,updatedAt) VALUES(1,1,1,'active','close',1,1)",
        )
        .run(),
    ).toThrow()
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions(taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES(1,1,1,'active',1,1)",
        )
        .run(),
    ).toThrow()
    expect(() => db.prepare('UPDATE agents SET computerId=1 WHERE id=1').run()).toThrow()
    db.prepare('UPDATE computers SET deletedAt=2 WHERE id=1').run()
    expect(() => db.prepare('UPDATE computers SET deletedAt=NULL WHERE id=1').run()).toThrow()
    db.prepare('DELETE FROM credentials WHERE id=1').run()
    const recreatedCredential = db
      .prepare('INSERT INTO credentials(name,createdAt,updatedAt) VALUES(820014,2,2)')
      .run()
    expect(Number(recreatedCredential.lastInsertRowid)).toBeGreaterThan(1)
  })
})

describe('static boundary', () => {
  it('contains no daemon execution trees or SDK dependency', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(pkg.name).toBe('beecodeai-server')
    expect(Object.keys(pkg.dependencies)).not.toContain('@anthropic-ai/claude-agent-sdk')
    const entries = readdirSync(new URL('../../src/', import.meta.url))
    for (const name of ['runtime', 'session', 'resources', 'client', 'cli', 'session-context.ts'])
      expect(entries).not.toContain(name)
    expect(readdirSync(new URL('../../', import.meta.url))).not.toContain('bin')
  })
})

it('publishes canonical fields and enums without daemon execution concepts', async () => {
  const schema = await import('../../src/schemas/canonical.js')
  expect(schema.CANONICAL_SESSION_FIELDS).toEqual([
    'id',
    'taskId',
    'agentId',
    'computerId',
    'desiredState',
    'desiredReason',
    'lastStatus',
    'lastStatusAt',
    'createdAt',
    'updatedAt',
    'desiredEndedAt',
  ])
  expect(schema.DESIRED_STATES).toEqual(['active', 'ended'])
  expect(schema.DESIRED_REASONS).toEqual([
    'task_lifecycle',
    'agent_paused',
    'close',
    'abandon',
    'computer_deleted',
  ])
  expect(schema.LAST_STATUSES).toEqual([
    'not_running',
    'preparing',
    'idle',
    'turn_running',
    'ended',
    'failed',
  ])
  expect(JSON.stringify(schema)).not.toMatch(
    /runtimeSessionId|lastConsumedEventId|workdir|heartbeat|last_seen|command|receipt/i,
  )
})

it('keeps the Drizzle schema enum sourced from the canonical runtime types', async () => {
  const runtimeTypes = await import('../../src/schemas/runtime-types.js')
  const schemaSource = readFileSync(new URL('../../src/db/schema.ts', import.meta.url), 'utf8')
  expect(schemaSource).toContain('import { AGENT_RUNTIME_TYPES }')
  expect(schemaSource).not.toMatch(/'claude'.*'codex'.*'opencode'/s)
  expect(runtimeTypes.AGENT_RUNTIME_TYPES).toEqual([
    'claude',
    'codex',
    'opencode',
    'codebuddy',
    'goose',
    'mimocode',
    'qwencode',
    'kimicode',
    'pi',
  ])
})

it('registers exactly the canonical Methods list and rejects duplicate registration', async () => {
  const { SERVER_METHODS } = await import('../../src/methods.js')
  const router = createRouter()
  expect(router.methods()).toEqual([...SERVER_METHODS].sort())
  expect(() => router.register('server/health', async () => ({}))).toThrow(
    'DuplicateMethod:server/health',
  )
  for (const method of router.methods()) {
    expect(method).toMatch(/^[a-z][A-Za-z]*(?:\/[a-z][A-Za-z]*)+$/)
    expect(method).not.toContain('/internal/')
  }
})

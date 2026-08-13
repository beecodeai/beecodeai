import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string
let db: ServerDatabase
let server: Server
let base: string
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'central-api-'))
  db = openDatabase(join(root, 'server.db'))
  const router = createRouter()
  router.register('test/constraint', async (ctx, params) => {
    const kind = (params as { kind?: string }).kind
    if (kind === 'unique') {
      ctx.deps.db.sqlite.exec(
        "CREATE TABLE IF NOT EXISTS constraint_unique(value TEXT UNIQUE); INSERT INTO constraint_unique VALUES('x'); INSERT INTO constraint_unique VALUES('x')",
      )
    } else if (kind === 'foreign-key') {
      ctx.deps.db.sqlite.exec(
        "INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES('missing','missing','missing','missing','active',1,1)",
      )
    } else if (kind === 'check') {
      ctx.deps.db.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS constraint_check(value INTEGER CHECK(value > 0)); INSERT INTO constraint_check VALUES(-1)',
      )
    } else if (kind === 'not-null') {
      ctx.deps.db.sqlite.exec(
        'CREATE TABLE IF NOT EXISTS constraint_not_null(value TEXT NOT NULL); INSERT INTO constraint_not_null VALUES(NULL)',
      )
    } else {
      const error = new Error('database is locked') as Error & { code: string }
      error.code = 'SQLITE_BUSY'
      throw error
    }
    return {}
  })
  const app = buildApp({
    deps: createServerDependencies(db, {
      publicUrl: 'https://center.example.test',
      attachmentDir: join(root, 'attachments'),
    }),
    router,
    version: 'test',
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('central business HTTP API', () => {
  it('maps real SQLite constraint and busy failures to stable non-500 RPC errors', async () => {
    const expected = {
      unique: ['ObjectAlreadyExists', 409],
      'foreign-key': ['ObjectNotFound', 404],
      check: ['InvalidParams', 400],
      'not-null': ['InvalidParams', 400],
      busy: ['ObjectInUse', 409],
    } as const
    for (const [kind, [code, status]] of Object.entries(expected)) {
      const result = await rpc('test/constraint', { kind })
      expect(result.response.status, kind).toBe(status)
      expect(result.body.code, kind).toBe(code)
    }
  })

  it('creates computers and returns a safely quoted install command', async () => {
    const { response, body } = await rpc('computer/create', { display_name: "Boss's laptop" })
    expect(response.status).toBe(200)
    expect(body.computer_id).toMatch(/^computer_[a-z0-9]+$/)
    expect(body.install_command).toContain('https://center.example.test')
    expect(body.install_command).toContain(body.computer_id)
    expect((await rpc('computer/list')).body).toMatchObject({
      computers: [{ display_name: "Boss's laptop" }],
    })
  })

  it('enforces immutable Agent and canonical Repo identities', async () => {
    const computer = (await rpc('computer/create', { display_name: 'C' })).body
      .computer_id as string
    expect(
      (await rpc('agent/create', { id: 'a1', computer_id: computer, runtime_type: 'claude' }))
        .response.status,
    ).toBe(200)
    const immutable = await rpc('agent/update', { id: 'a1', computer_id: 'other' })
    expect(immutable.response.status).toBe(409)
    expect(immutable.body.code).toBe('ImmutableField')
    expect(
      (
        await rpc('repo/create', {
          id: 'r1',
          repo_type: 'git',
          git_url: 'git@example/repo.git',
          local_path: '/bad',
        })
      ).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('repo/create', {
          id: 'local',
          repo_type: 'local_path',
          computer_id: computer,
          local_path: 'relative',
        })
      ).response.status,
    ).toBe(400)
  })

  it('commits Task events and projection atomically and rejects local_path cross-computer members', async () => {
    const c1 = (await rpc('computer/create', { display_name: 'C1' })).body.computer_id as string
    const c2 = (await rpc('computer/create', { display_name: 'C2' })).body.computer_id as string
    await rpc('agent/create', { id: 'a1', computer_id: c1, runtime_type: 'claude' })
    await rpc('agent/create', { id: 'a2', computer_id: c2, runtime_type: 'claude' })
    await rpc('repo/create', {
      id: 'r1',
      repo_type: 'local_path',
      computer_id: c1,
      local_path: '/repo',
    })
    const task = (await rpc('task/create', { repo_id: 'r1', title: 'Task' })).body
    const mismatch = await rpc('task/updateAgents', {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'a2' }],
    })
    expect(mismatch.response.status).toBe(409)
    expect(mismatch.body.code).toBe('RepoComputerMismatch')
    expect(
      (
        await rpc('task/updateAgents', {
          id: task.id,
          changes: [{ action: 'assign_agent', agent_id: 'a1' }],
        })
      ).response.status,
    ).toBe(200)
    const events = (await rpc('task/getEvents', { task_id: task.id, after_event_id: 0 })).body
      .events as Array<Record<string, unknown>>
    expect(events.map((event) => event.type)).toEqual(['task_created', 'agents_updated'])
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agent_ids: ['a1'],
      last_event_id: events[1]?.id,
    })
  })
})

describe('center secrets, workflow, context, and attachments', () => {
  it('keeps secret detail out of list responses and logs', async () => {
    const canary = 'SECRET_CANARY_452'
    const lines: string[] = []
    const original = console.log
    console.log = (line?: unknown) => lines.push(String(line))
    try {
      expect(
        (
          await rpc('credential/create', {
            id: 'cred',
            name: 'Credential',
            env_text: `TOKEN=${canary}`,
            files: [{ name: 'secret.txt', content: canary, content_encoding: 'utf8' }],
          })
        ).response.status,
      ).toBe(200)
      expect(JSON.stringify((await rpc('credential/get', { id: 'cred' })).body)).toContain(canary)
      expect(JSON.stringify((await rpc('credential/list')).body)).not.toContain(canary)
      expect(
        (await rpc('model-provider/create', { id: 'provider', env: { API_KEY: canary } })).response
          .status,
      ).toBe(200)
      expect(JSON.stringify((await rpc('model-provider/list')).body)).not.toContain(canary)
    } finally {
      console.log = original
    }
    expect(lines.join('\n')).not.toContain(canary)
    expect(lines.join('\n')).toContain('credential/create')
  })

  it('records Agent author only from a matching trusted Session context', async () => {
    const computer = (await rpc('computer/create', { display_name: 'C' })).body
      .computer_id as string
    await rpc('agent/create', { id: 'agent', computer_id: computer, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'repo', repo_type: 'git', git_url: 'git@example/repo.git' })
    const task = (await rpc('task/create', { repo_id: 'repo', title: 'Task' })).body
    await rpc('task/updateAgents', {
      id: task.id,
      changes: [{ action: 'assign_agent', agent_id: 'agent' }],
    })
    const plannedSession = db.sqlite
      .prepare("SELECT id FROM sessions WHERE task_id=? AND agent_id=? AND desired_state='active'")
      .get(task.id, 'agent') as { id: string }
    const encoded = Buffer.from(
      JSON.stringify({
        server_url: base,
        daemon_url: 'http://127.0.0.1:9628',
        session_id: plannedSession.id,
        agent_id: 'agent',
        task_id: task.id,
      }),
    ).toString('base64url')
    const response = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beecodeai-session-context': encoded },
      body: JSON.stringify({ task_id: task.id, content: 'agent comment', attachment_refs: [] }),
    })
    expect(response.status).toBe(200)
    const events = (await rpc('task/getEvents', { task_id: task.id })).body.events as Array<
      Record<string, unknown>
    >
    expect(events.at(-1)).toMatchObject({
      author_type: 'agent',
      author_id: 'agent',
      author_task_id: task.id,
    })
    const bad = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-beecodeai-session-context': Buffer.from(
          JSON.stringify({
            server_url: base,
            daemon_url: 'http://127.0.0.1:9628',
            session_id: plannedSession.id,
            agent_id: 'other',
            task_id: task.id,
          }),
        ).toString('base64url'),
      },
      body: JSON.stringify({ task_id: task.id, content: 'bad', attachment_refs: [] }),
    })
    expect(bad.status).toBe(403)
  })

  it('stores exact attachment bytes, validates references, and protects referenced deletion', async () => {
    await rpc('repo/create', { id: 'repo', repo_type: 'git', git_url: 'git@example/repo.git' })
    const task = (await rpc('task/create', { repo_id: 'repo', title: 'Task' })).body
    const bytes = new Uint8Array([0, 255, 1, 2, 3])
    const form = new FormData()
    form.set('task_id', String(task.id))
    form.set('file', new File([bytes], 'blob.bin', { type: 'application/octet-stream' }))
    const uploaded = await fetch(`${base}/api/attachment/upload`, { method: 'POST', body: form })
    expect(uploaded.status).toBe(200)
    const attachment = (await uploaded.json()) as Record<string, unknown>
    const downloaded = await fetch(`${base}/api/attachment/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: attachment.id }),
    })
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes)
    expect(
      (
        await rpc('comment/create', {
          task_id: task.id,
          content: `[file](attachment://${attachment.content_ref})`,
          attachment_refs: [attachment.content_ref],
        })
      ).response.status,
    ).toBe(200)
    const deletion = await rpc('attachment/delete', { id: attachment.id })
    expect(deletion.response.status).toBe(409)
    expect(deletion.body.code).toBe('ObjectInUse')
    const codeOnly = await rpc('comment/create', {
      task_id: task.id,
      content: `\`[fake](attachment://${attachment.content_ref})\``,
      attachment_refs: [],
    })
    expect(codeOnly.response.status).toBe(200)
  })

  it('copies attachment bytes and rewrites only Markdown links', async () => {
    await rpc('repo/create', { id: 'source', repo_type: 'git', git_url: 'git@example/source.git' })
    await rpc('repo/create', { id: 'target', repo_type: 'git', git_url: 'git@example/target.git' })
    const task = (await rpc('task/create', { repo_id: 'source', title: 'Task' })).body
    const form = new FormData()
    form.set('task_id', String(task.id))
    form.set('file', new File([new Uint8Array([7, 8, 9])], 'a.bin'))
    const attachment = (await (
      await fetch(`${base}/api/attachment/upload`, { method: 'POST', body: form })
    ).json()) as Record<string, unknown>
    await rpc('comment/create', {
      task_id: task.id,
      content: `[file](attachment://${attachment.content_ref}) and \`attachment://${attachment.content_ref}\``,
      attachment_refs: [attachment.content_ref],
    })
    const copied = await rpc('task/copy', { id: task.id, target_repo_id: 'target' })
    expect(copied.response.status).toBe(200)
    expect(copied.body).toMatchObject({ repo_id: 'target', agent_ids: [] })
    const comments = (await rpc('comment/list', { task_id: copied.body.id })).body
      .comments as Array<{ content: string }>
    expect(comments[0]?.content).toContain('`attachment://')
    expect(comments[0]?.content).not.toContain(`[file](attachment://${attachment.content_ref})`)
    expect((await rpc('task/get', { id: task.id })).body.status).toBe('closed')
  })

  it('enforces Workflow roles without changing active Session desired state', async () => {
    const computer = (await rpc('computer/create', { display_name: 'C' })).body
      .computer_id as string
    await rpc('agent/create', { id: 'reviewer', computer_id: computer, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'repo', repo_type: 'git', git_url: 'git@example/repo.git' })
    const task = (await rpc('task/create', { repo_id: 'repo', title: 'Task' })).body
    await rpc('task/updateAgents', {
      id: task.id,
      changes: [
        { action: 'assign_agent', agent_id: 'reviewer' },
        { action: 'assign_role', role: 'reviewer', to_agent_id: 'reviewer' },
      ],
    })
    const plannedReviewerSession = db.sqlite
      .prepare("SELECT id FROM sessions WHERE task_id=? AND agent_id=? AND desired_state='active'")
      .get(task.id, 'reviewer') as { id: string }
    const context = Buffer.from(
      JSON.stringify({
        server_url: base,
        daemon_url: 'http://127.0.0.1:9628',
        session_id: plannedReviewerSession.id,
        agent_id: 'reviewer',
        task_id: task.id,
      }),
    ).toString('base64url')
    const before = db.sqlite
      .prepare('SELECT desired_state FROM sessions WHERE id=?')
      .get(plannedReviewerSession.id)
    const response = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beecodeai-session-context': context },
      body: JSON.stringify({
        task_id: task.id,
        content: 'proposal',
        attachment_refs: [],
        workflow_action: 'propose',
      }),
    })
    expect(response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body.workflow_stage).toBe('proposed')
    expect(
      db.sqlite
        .prepare('SELECT desired_state FROM sessions WHERE id=?')
        .get(plannedReviewerSession.id),
    ).toEqual(before)
  })
})

describe('error mapping and boundary guards', () => {
  it('maps every BPR 3 business error code to its stable HTTP status', async () => {
    const errors = await import('../../src/errors.js')
    const expected: Record<string, number> = {
      ObjectNotFound: 404,
      ComputerNotFound: 404,
      SessionNotFound: 404,
      PermissionDenied: 403,
      ObjectInUse: 409,
      ImmutableField: 409,
      ComputerDeleted: 409,
      RepoComputerMismatch: 409,
      AttachmentNotReady: 409,
      AttachmentReferenceMismatch: 409,
      ObjectAlreadyExists: 409,
      InvalidWorkflowTransition: 409,
    }
    for (const [code, status] of Object.entries(expected))
      expect(errors.errorCodeToHttpStatus(code as never)).toBe(status)
  })

  it('keeps device-only and legacy aliases unregistered', async () => {
    for (const method of ['daemon/session/ensure', 'runtime/listModels']) {
      const result = await rpc(method)
      expect(result.response.status, method).toBe(404)
      expect(result.body.code).toBe('MethodNotFound')
    }
  })

  it('rejects writes tied to a deleted Computer fixture', async () => {
    const computer = (await rpc('computer/create', { display_name: 'Deleted' })).body
      .computer_id as string
    db.sqlite
      .prepare('UPDATE computers SET deleted_at=?,updated_at=? WHERE id=?')
      .run(Date.now(), Date.now(), computer)
    expect(
      (await rpc('agent/create', { id: 'agent', computer_id: computer, runtime_type: 'claude' }))
        .body.code,
    ).toBe('ComputerDeleted')
    expect(
      (
        await rpc('repo/create', {
          id: 'repo',
          repo_type: 'local_path',
          computer_id: computer,
          local_path: '/repo',
        })
      ).body.code,
    ).toBe('ComputerDeleted')
  })

  it('allocates unique Task numbers under concurrent HTTP creates', async () => {
    await rpc('repo/create', { id: 'repo', repo_type: 'git', git_url: 'git@example/repo.git' })
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        rpc('task/create', { repo_id: 'repo', title: `T${index}` }),
      ),
    )
    expect(created.every(({ response }) => response.status === 200)).toBe(true)
    const nums = created.map(({ body }) => body.num as number)
    expect(new Set(nums).size).toBe(nums.length)
  })
})

describe('CRUD completeness and Task copy protection', () => {
  it('supports Provider, Credential, Memory, Collection CRUD and ObjectInUse', async () => {
    await rpc('model-provider/create', { id: 'p', env: { TOKEN: 'x' } })
    const computer = (await rpc('computer/create', { display_name: 'C' })).body
      .computer_id as string
    await rpc('agent/create', {
      id: 'a',
      computer_id: computer,
      runtime_type: 'claude',
      provider_id: 'p',
    })
    expect((await rpc('model-provider/delete', { id: 'p' })).body.code).toBe('ObjectInUse')
    await rpc('credential/create', { id: 'c', env_text: 'A=B' })
    await rpc('repo/create', {
      id: 'r',
      repo_type: 'git',
      git_url: 'git@example/r.git',
      credential_ids: ['c'],
    })
    expect((await rpc('credential/delete', { id: 'c' })).body.code).toBe('ObjectInUse')
    const memory = (
      await rpc('memory/add', { agent_id: 'a', content: 'remember', maintained_by: 'human' })
    ).body
    expect((await rpc('memory/edit', { id: memory.id, content: 'updated' })).body.content).toBe(
      'updated',
    )
    await rpc('memory/forget', { id: memory.id })
    expect((await rpc('memory/list', { agent_id: 'a' })).body.memories).toEqual([])
    await rpc('memory/restore', { id: memory.id })
    expect(((await rpc('memory/list', { agent_id: 'a' })).body.memories as unknown[]).length).toBe(
      1,
    )
    const collection = (await rpc('collection/create', { name: 'View', repo_ids: ['r'] })).body
    expect((await rpc('collection/get', { id: collection.id })).body.repo_ids).toEqual(['r'])
    await rpc('collection/update', { id: collection.id, name: 'Renamed' })
    expect((await rpc('collection/delete', { id: collection.id })).body.deleted).toBe(true)
  })

  it('blocks Task copy while a source Session is desired active', async () => {
    const computer = (await rpc('computer/create', { display_name: 'C' })).body
      .computer_id as string
    await rpc('agent/create', { id: 'a', computer_id: computer, runtime_type: 'claude' })
    await rpc('repo/create', { id: 'r1', repo_type: 'git', git_url: 'git@example/r1.git' })
    await rpc('repo/create', { id: 'r2', repo_type: 'git', git_url: 'git@example/r2.git' })
    const task = (await rpc('task/create', { repo_id: 'r1', title: 'T' })).body
    db.sqlite
      .prepare(
        "INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES('s',?,?,?,'active',1,1)",
      )
      .run(task.id, 'a', computer)
    const copied = await rpc('task/copy', { id: task.id, target_repo_id: 'r2' })
    expect(copied.response.status).toBe(409)
    expect(copied.body.code).toBe('ObjectInUse')
    expect((await rpc('task/get', { id: task.id })).body.status).toBe('open')
  })
})

it('validates recurring configuration and derives the durable next occurrence on create and update', async () => {
  const repo = 'recurring-repo'
  expect(
    (
      await rpc('repo/create', {
        id: repo,
        repo_type: 'git',
        git_url: 'https://github.com/acme/recurring.git',
      })
    ).response.status,
  ).toBe(200)
  expect(
    (
      await rpc('task/create', {
        repo_id: repo,
        title: 'invalid',
        is_recurring: true,
        recurrence_rule: 'not-an-rrule',
        dtstart: Date.now() + 60_000,
      })
    ).body.code,
  ).toBe('InvalidParams')
  const first = Date.now() + 60_000
  const created = await rpc('task/create', {
    repo_id: repo,
    title: 'recurring',
    is_recurring: true,
    recurrence_rule: 'FREQ=DAILY',
    dtstart: first,
  })
  expect(created.response.status).toBe(200)
  expect(created.body.next_run_at).toBe(first)
  const second = first + 1_000
  const updated = await rpc('task/update', {
    id: created.body.id,
    recurrence_rule: 'FREQ=HOURLY',
    dtstart: second,
  })
  expect(updated.response.status).toBe(200)
  expect(updated.body.next_run_at).toBe(second)
})

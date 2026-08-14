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
let taskId: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-memory-'))
  db = openDatabase(join(root, 'server.db'))
  const app = buildApp({
    deps: createServerDependencies(db, {
      publicUrl: 'https://center.example.test',
      attachmentDir: join(root, 'attachments'),
    }),
    router: createRouter(),
    version: 'test',
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`

  const computerId = (await rpc('computer/create', { displayName: 'Memory computer' })).body
    .computerId as string
  await rpc('agent/create', { id: 'agent-a', computerId, runtimeType: 'claude' })
  await rpc('repo/create', { id: 'repo-a', repoType: 'git', gitUrl: 'git@example/repo.git' })
  taskId = (await rpc('task/create', { repoId: 'repo-a', title: 'Memory task' })).body.id as string
  db.sqlite.prepare('UPDATE tasks SET agentIds=? WHERE id=?').run('["agent-a"]', taskId)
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

function insertMemory(input: {
  content: string
  lastActivatedAt: number
  maintainedBy?: 'human' | 'agent'
  deletedAt?: number | null
}) {
  const result = db.sqlite
    .prepare(
      `INSERT INTO agentMemories(
        agentId,content,maintainedBy,createdTaskId,lastUsedTaskId,
        lastActivatedAt,createdAt,updatedAt,deletedAt
      ) VALUES('agent-a',?,?,NULL,NULL,?,?,?,?)`,
    )
    .run(
      input.content,
      input.maintainedBy ?? 'human',
      input.lastActivatedAt,
      input.lastActivatedAt,
      input.lastActivatedAt,
      input.deletedAt ?? null,
    )
  return Number(result.lastInsertRowid)
}

const humanActor = () => ({
  agentId: 'agent-a',
  authorType: 'human' as const,
  includeForgotten: true,
})
const agentActor = () => ({
  agentId: 'agent-a',
  authorType: 'agent' as const,
  authorId: 'agent-a',
  authorTaskId: taskId,
})

describe('Server-owned Agent Memory contract', () => {
  it('packs exactly 8000 Unicode code points and continues after an overflowing record', async () => {
    const exactId = insertMemory({ content: '😀'.repeat(8_000), lastActivatedAt: 300 })
    const overflowId = insertMemory({ content: 'too large', lastActivatedAt: 200 })
    const laterId = insertMemory({ content: '', lastActivatedAt: 100 })

    const result = await rpc('memory/list', { agentId: 'agent-a', includeForgotten: false })

    expect(result.response.status).toBe(200)
    expect(result.body).toEqual({
      effectiveContext: { capacityChars: 8_000, usedChars: 8_000 },
      items: [
        expect.objectContaining({
          id: exactId,
          status: 'active',
          rank: 1,
          contentChars: 8_000,
        }),
        expect.objectContaining({ id: overflowId, status: 'overflow', rank: 2 }),
        expect.objectContaining({ id: laterId, status: 'active', rank: 3, contentChars: 0 }),
      ],
    })
  })

  it('returns camelCase state and completes the Human forget restore purge lifecycle', async () => {
    const added = await rpc('memory/add', { ...humanActor(), contents: ['first', 'second'] })
    expect(added.response.status).toBe(200)
    expect(added.body).toMatchObject({
      effectiveContext: { capacityChars: 8_000, usedChars: 11 },
      affectedMemoryIds: [expect.any(Number), expect.any(Number)],
      items: [
        expect.objectContaining({ maintainedBy: 'human', status: 'active', contentChars: 6 }),
        expect.objectContaining({ maintainedBy: 'human', status: 'active', contentChars: 5 }),
      ],
    })
    expect(JSON.stringify(added.body)).not.toMatch(/effective_context|affected_memory_ids|maintained_by/)
    const ids = added.body.affectedMemoryIds as number[]

    const forgotten = await rpc('memory/forget', { ...humanActor(), ids })
    expect(forgotten.body).toMatchObject({
      affectedMemoryIds: ids,
      effectiveContext: { usedChars: 0 },
      items: [
        expect.objectContaining({ id: ids[1], status: 'forgotten', rank: null }),
        expect.objectContaining({ id: ids[0], status: 'forgotten', rank: null }),
      ],
    })

    const restored = await rpc('memory/restore', { ...humanActor(), ids })
    expect(restored.body).toMatchObject({ affectedMemoryIds: ids })
    expect((restored.body.items as Array<{ status: string }>).every((item) => item.status === 'active'))
      .toBe(true)

    await rpc('memory/forget', { ...humanActor(), ids })
    const purged = await rpc('memory/purge', { ...humanActor(), ids })
    expect(purged.body).toEqual({
      affectedMemoryIds: ids,
      effectiveContext: { capacityChars: 8_000, usedChars: 0 },
      items: [],
    })
  })

  it('requires the full Agent actor triple but allows Human mutations without author IDs', async () => {
    const human = await rpc('memory/add', {
      agentId: 'agent-a',
      authorType: 'human',
      contents: ['human fact'],
    })
    expect(human.response.status).toBe(200)

    const missingTask = await rpc('memory/add', {
      agentId: 'agent-a',
      authorType: 'agent',
      authorId: 'agent-a',
      contents: ['agent fact'],
    })
    expect(missingTask.response.status).toBe(400)
    expect(missingTask.body.code).toBe('InvalidParams')

    const agent = await rpc('memory/add', { ...agentActor(), contents: ['agent fact'] })
    expect(agent.response.status).toBe(200)
    expect(agent.body).toMatchObject({
      items: [expect.objectContaining({ content: 'agent fact', maintainedBy: 'agent' })],
    })
  })

  it('rejects an invalid batch without partial writes and makes same-task reinforce a no-op', async () => {
    const added = await rpc('memory/add', { ...agentActor(), contents: ['one', 'two'] })
    const ids = added.body.affectedMemoryIds as number[]

    const invalid = await rpc('memory/forget', {
      ...agentActor(),
      ids: [ids[0], 999_999],
    })
    expect(invalid.response.status).toBe(400)
    expect(
      db.sqlite
        .prepare('SELECT count(*) FROM agentMemories WHERE id IN (?,?) AND deletedAt IS NOT NULL')
        .pluck()
        .get(ids[0], ids[1]),
    ).toBe(0)

    const first = await rpc('memory/reinforce', { ...agentActor(), ids })
    expect(first.body).toMatchObject({ affectedMemoryIds: ids })
    const second = await rpc('memory/reinforce', { ...agentActor(), ids })
    expect(second.body).toMatchObject({ affectedMemoryIds: [] })
  })

  it('strictly rejects the legacy simplified route shapes', async () => {
    expect(
      (await rpc('memory/list', { agentId: 'agent-a', includeDeleted: true })).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('memory/add', {
          agentId: 'agent-a',
          content: 'legacy',
          maintainedBy: 'human',
        })
      ).response.status,
    ).toBe(400)
    expect((await rpc('memory/forget', { id: 1 })).response.status).toBe(400)
  })
})

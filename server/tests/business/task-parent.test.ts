import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-parent-'))
  target = await openTestDatabase('task_parent')
  humanToken = await seedHumanSession(target.database, 'task-parent')
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepo(name: string): Promise<Record<string, unknown>> {
  return (await rpc('repo/create', { name, repoType: 'git', gitUrl: `git@example/${name}.git` }))
    .body
}

async function createTask(
  repoId: unknown,
  title: string,
  parentTaskId?: number,
): Promise<Record<string, unknown>> {
  return (
    await rpc('task/create', {
      repoId,
      title,
      ...(parentTaskId === undefined ? {} : { parentTaskId }),
    })
  ).body
}

describe('task parent relationship', () => {
  it('creates a child task and exposes parentTaskId + parentTitle on read', async () => {
    const repo = await createRepo('parent-title')
    const parent = await createTask(repo.id, 'Parent')
    const child = await createTask(repo.id, 'Child', Number(parent.id))
    expect(child.parentTaskId).toBe(parent.id)

    const got = (await rpc('task/get', { id: child.id })).body
    expect(got.parentTaskId).toBe(parent.id)
    expect(got.parentTitle).toBe('Parent')

    const list = (await rpc('task/list', {})).body as { items: Array<Record<string, unknown>> }
    expect(list.items.find((task) => task.id === child.id)?.parentTaskId).toBe(parent.id)
  })

  it('defaults parentTaskId to null and reports no parentTitle', async () => {
    const repo = await createRepo('no-parent')
    const task = await createTask(repo.id, 'Top level')
    expect(task.parentTaskId).toBeNull()
    const got = (await rpc('task/get', { id: task.id })).body
    expect(got.parentTaskId).toBeNull()
    expect(got.parentTitle).toBeNull()
  })

  it('rejects missing and closed parents on create', async () => {
    const repo = await createRepo('create-invalid')
    const missing = await rpc('task/create', {
      repoId: repo.id,
      title: 'Missing parent',
      parentTaskId: 999999999,
    })
    expect(missing.response.ok).toBe(false)
    expect(missing.body.code).toBe('InvalidParams')

    const closedParent = await createTask(repo.id, 'Closed parent')
    await rpc('task/close', { id: closedParent.id })
    const closed = await rpc('task/create', {
      repoId: repo.id,
      title: 'Child of closed',
      parentTaskId: closedParent.id,
    })
    expect(closed.response.ok).toBe(false)
    expect(closed.body.code).toBe('InvalidParams')
  })

  it('sets, changes and clears the parent through task/setParent', async () => {
    const repo = await createRepo('setparent')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B')
    const c = await createTask(repo.id, 'C')

    const set = await rpc('task/setParent', { id: b.id, parentTaskId: a.id })
    expect(set.response.ok).toBe(true)
    expect(set.body).toEqual({ id: b.id, parentTaskId: a.id })

    const changed = await rpc('task/setParent', { id: b.id, parentTaskId: c.id })
    expect(changed.body.parentTaskId).toBe(c.id)

    const cleared = await rpc('task/setParent', { id: b.id, parentTaskId: null })
    expect(cleared.body.parentTaskId).toBeNull()
    expect((await rpc('task/get', { id: b.id })).body.parentTaskId).toBeNull()
  })

  it('rejects self-parent, cycles, closed parents and missing tasks', async () => {
    const repo = await createRepo('setparent-invalid')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B', Number(a.id))

    const self = await rpc('task/setParent', { id: a.id, parentTaskId: a.id })
    expect(self.body.code).toBe('InvalidParams')

    const cycle = await rpc('task/setParent', { id: a.id, parentTaskId: b.id })
    expect(cycle.body.code).toBe('InvalidParams')

    await rpc('task/close', { id: a.id })
    const closed = await rpc('task/setParent', { id: b.id, parentTaskId: a.id })
    expect(closed.body.code).toBe('InvalidParams')

    const missingTarget = await rpc('task/setParent', { id: 999999999, parentTaskId: null })
    expect(missingTarget.body.code).toBe('ObjectNotFound')
  })

  it('rejects an Agent (Computer) principal from task/setParent', async () => {
    const computerToken = `2147483001.${Buffer.alloc(32, 0x51).toString('base64url')}`
    const response = await fetch(`${base}/api/task/setParent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Computer ${computerToken}` },
      body: JSON.stringify({ id: 1, parentTaskId: null }),
    })
    expect(response.ok).toBe(false)
  })
})

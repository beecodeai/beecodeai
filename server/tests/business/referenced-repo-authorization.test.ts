/**
 * 引用代码库写入门（SEC-REFREPO-01）：
 * 评论、流程动作正文、任务创建描述、task/update 描述里的 mention://repo/<id>
 * 都必须由发起人当前可读，否则 403；已在任务存量里的 id 不重复校验（转述不误拒）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root = ''
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let base = ''
let A = { id: 0, token: '' }
let B = { id: 0, token: '' }
let S = { id: 0, token: '' }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'referenced-repo-auth-'))
  target = await openTestDatabase('referenced_repo_auth')
  db = target.database
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() })))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
  A = await seedUser('refauth-a')
  B = await seedUser('refauth-b')
  S = await seedUser('refauth-super', true)
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function seedUser(label: string, isSuperAdmin = false) {
  const token = await seedHumanSession(db, label, { isSuperAdmin })
  const row = await target.one<{ id: number }>('SELECT max(id)::int AS id FROM users')
  if (!row) throw new Error('seed user failed')
  return { id: row.id, token }
}

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function createRepo(token: string, name: string) {
  const created = await rpc(
    'repo/create',
    { name, repoType: 'git', gitUrl: 'git@example/' + name + '.git' },
    token,
  )
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

async function createTask(token: string, repoId: number, description?: string) {
  const created = await rpc(
    'task/create',
    { repoId, title: 'Task', ...(description ? { description } : {}) },
    token,
  )
  return created
}

async function taskRefs(taskId: number, token: string): Promise<number[]> {
  const res = await rpc('task/get', { id: taskId }, token)
  expect(res.response.status).toBe(200)
  return res.body.referencedRepoIds as number[]
}

function repoMention(repoId: number) {
  return '[X](mention://repo/' + repoId + ')'
}

describe('referenced repo write authorization', () => {
  it('rejects a comment referencing a repo the commenter cannot read', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    expect(
      (await rpc('repo/addMember', { repoId: R, userId: B.id }, A.token)).response.status,
    ).toBe(200)
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const denied = await rpc('comment/create', { taskId, content: repoMention(X) }, B.token)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    expect(await taskRefs(taskId, A.token)).toEqual([])
  })

  it('accepts a comment referencing a repo the commenter can read', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const ok = await rpc('comment/create', { taskId, content: repoMention(X) }, A.token)
    expect(ok.response.status).toBe(200)
    expect(await taskRefs(taskId, A.token)).toEqual([X])
  })

  it('rejects task creation whose description references an unreadable repo', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    await rpc('repo/addMember', { repoId: R, userId: B.id }, A.token)

    const denied = await createTask(B.token, R, repoMention(X))
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })

  it('accepts task creation whose description references a readable repo', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    const created = await createTask(A.token, R, repoMention(X))
    expect(created.response.status).toBe(200)
    expect(created.body.referencedRepoIds).toEqual([X])
  })

  it('skips refs already on the task (restating by another member is not 403)', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    await rpc('repo/addMember', { repoId: R, userId: B.id }, A.token)
    const task = await createTask(A.token, R, repoMention(X))
    const taskId = task.body.id as number
    expect(await taskRefs(taskId, A.token)).toEqual([X])

    const ok = await rpc('comment/create', { taskId, content: '转述 ' + repoMention(X) }, B.token)
    expect(ok.response.status).toBe(200)
    expect(await taskRefs(taskId, A.token)).toEqual([X])
  })

  it('rejects a workflow action body referencing an unreadable repo', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    await rpc('repo/addMember', { repoId: R, userId: B.id }, A.token)
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const denied = await rpc(
      'comment/create',
      { taskId, workflowAction: 'approve-proposal', content: repoMention(X) },
      B.token,
    )
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const current = await rpc('task/get', { id: taskId }, A.token)
    expect(current.body.workflowStage).toBe('discussing')
    expect(await taskRefs(taskId, A.token)).toEqual([])
  })

  it('accepts a workflow action body referencing a readable repo', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const ok = await rpc(
      'comment/create',
      { taskId, workflowAction: 'approve-proposal', content: repoMention(X) },
      A.token,
    )
    expect(ok.response.status).toBe(200)
    expect(await taskRefs(taskId, A.token)).toEqual([X])
  })

  it('re-parses repo mentions on task/update description, union without delete', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    await rpc('repo/addMember', { repoId: R, userId: B.id }, A.token)
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const denied = await rpc('task/update', { id: taskId, description: repoMention(X) }, B.token)
    expect(denied.response.status).toBe(403)
    expect(await taskRefs(taskId, A.token)).toEqual([])

    const ok = await rpc('task/update', { id: taskId, description: repoMention(X) }, A.token)
    expect(ok.response.status).toBe(200)
    expect(await taskRefs(taskId, A.token)).toEqual([X])

    // 描述删掉 mention：引用只进不出，仍保留。
    const cleared = await rpc('task/update', { id: taskId, description: 'no mention' }, A.token)
    expect(cleared.response.status).toBe(200)
    expect(await taskRefs(taskId, A.token)).toEqual([X])
  })

  it('allows a superadmin to reference any live repo', async () => {
    const R = await createRepo(A.token, 'main')
    const X = await createRepo(A.token, 'private-x')
    const task = await createTask(A.token, R)
    const taskId = task.body.id as number

    const ok = await rpc('comment/create', { taskId, content: repoMention(X) }, S.token)
    expect(ok.response.status).toBe(200)
    expect(await taskRefs(taskId, S.token)).toEqual([X])
  })
})

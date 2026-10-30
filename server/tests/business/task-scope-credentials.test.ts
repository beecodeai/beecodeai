/**
 * TASK-CRED-01：任务作用域凭证（临时凭证）业务测试。
 *
 * 覆盖：createTemporary 单事务绑定任务、密文落库、scope=task 只读、
 * canReadRepo 读/删、save/update 拒绝、任务关闭清理、100 KiB 校验、
 * 持久凭证 upsertFiles/removeFiles 的 id 键增量语义。
 */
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
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let tokenA: string
let tokenB: string
let superToken: string
let userB: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-scope-credentials-'))
  target = await openTestDatabase('task_scope_credentials')
  tokenA = await seedHumanSession(target.database, 'taskcred-a')
  tokenB = await seedHumanSession(target.database, 'taskcred-b')
  superToken = await seedHumanSession(target.database, 'taskcred-super', { isSuperAdmin: true })
  const users = await target.client.query('SELECT "id" FROM "users" ORDER BY "id"')
  userB = Number(users.rows[1]?.id)
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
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

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function createRepo(token: string, name = 'Task credential repo') {
  const created = await rpc(
    'repo/create',
    { teamId: 1, name, repoType: 'git', gitUrl: 'git@example/taskcred.git' },
    token,
  )
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

async function createTask(token: string, repoId: number, title = 'Task') {
  const created = await rpc('task/create', { repoId, title }, token)
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

function createTemporary(
  token: string,
  taskId: number,
  name: string,
  content: string,
  contentEncoding: 'utf8' | 'base64' = 'utf8',
) {
  return rpc('credential/createTemporary', { taskId, name, content, contentEncoding }, token)
}

describe('task-scoped credentials', () => {
  it('creates an encrypted task credential, binds the task, and exposes it read-only', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const content = Buffer.from('certificate-bytes', 'utf8').toString('base64')
    const created = await createTemporary(tokenA, taskId, '证书.pem', content, 'base64')
    expect(created.response.status).toBe(200)
    const credentialId = created.body.credentialId as number
    expect(created.body.name).toBe('证书.pem')

    const row = await target.one<{
      taskId: number
      ownerUserId: number | null
      name: string
      envText: string
    }>('SELECT "taskId","ownerUserId","name","envText" FROM "credentials" WHERE "id"=$1', [
      credentialId,
    ])
    expect(Number(row?.taskId)).toBe(taskId)
    expect(row?.ownerUserId).toBeNull()
    expect(row?.name).toBe('证书.pem')
    // envText 为空（任务凭证不带 env），空值不加密
    expect(row?.envText).toBe('')
    const file = await target.one<{ name: string; content: string; sizeBytes: number }>(
      'SELECT "name","content","sizeBytes" FROM "credentialFiles" WHERE "credentialId"=$1',
      [credentialId],
    )
    expect(file?.name).toBe('tmp-credential.pem')
    expect(file?.content.startsWith('enc:')).toBe(true)
    expect(Number(file?.sizeBytes)).toBe(Buffer.byteLength('certificate-bytes', 'utf8'))
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    expect(taskRow?.credentialIds).toContain(credentialId)

    const detail = await rpc('credential/get', { id: credentialId }, tokenA)
    expect(detail.response.status).toBe(200)
    expect(detail.body).toMatchObject({
      scope: 'task',
      taskId,
    })
    expect('canManage' in detail.body).toBe(false)
    expect('canDelete' in detail.body).toBe(false)
    const revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    expect(revealed.body.files[0]).toMatchObject({
      name: 'tmp-credential.pem',
      content,
      contentEncoding: 'base64',
    })
    expect(typeof revealed.body.files[0].id).toBe('number')

    // 非成员不可读；超管可读
    expect((await rpc('credential/get', { id: credentialId }, tokenB)).response.status).toBe(403)
    expect((await rpc('credential/get', { id: credentialId }, superToken)).response.status).toBe(
      200,
    )

    // 只读：save/update 对普通成员与超管都拒绝
    expect(
      (await rpc('credential/update', { id: credentialId, name: 'x' }, tokenA)).body.code,
    ).toBe('InvalidParams')
  })

  it('lets repo members read but not manage, and delete hides the credential from the task card', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const created = await createTemporary(tokenA, taskId, 'secret.env', 'TOKEN=1')
    const credentialId = created.body.credentialId as number
    const sourceFile = await target.one<{ name: string }>(
      'SELECT "name" FROM "credentialFiles" WHERE "credentialId"=$1',
      [credentialId],
    )
    expect(sourceFile?.name).toBe('tmp-credential.env')

    const sharedRepo = await rpc('repo/get', { id: repoId }, tokenA)
    await rpc('team/addMember', { teamId: sharedRepo.body.teamId, userId: userB }, tokenA)
    expect((await rpc('credential/get', { id: credentialId }, tokenB)).response.status).toBe(200)
    expect(
      (await rpc('credential/reveal', { id: credentialId }, tokenB)).body.files[0].content,
    ).toBe('TOKEN=1')

    expect((await rpc('credential/delete', { id: credentialId }, tokenB)).body).toEqual({
      deleted: true,
    })
    const row = await target.one<{ envText: string; deletedAt: number | null }>(
      'SELECT "envText","deletedAt" FROM "credentials" WHERE "id"=$1',
      [credentialId],
    )
    expect(row?.envText).toBe('')
    expect(Number(row?.deletedAt)).toBeGreaterThan(0)
    const file = await target.one<{ content: string; sizeBytes: number }>(
      'SELECT "content","sizeBytes" FROM "credentialFiles" WHERE "credentialId"=$1',
      [credentialId],
    )
    expect(file?.content).toBe('')
    expect(Number(file?.sizeBytes)).toBe(0)
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    // 故意不回写：任务卡按读侧过滤，存储层保留 id。
    expect(taskRow?.credentialIds).toContain(credentialId)
    expect((await rpc('task/getCredentials', { id: taskId }, tokenA)).body.items).toEqual([])
    expect((await rpc('credential/get', { id: credentialId }, tokenA)).response.status).toBe(404)
  })

  it('cleans task credential content and hides it on task close', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const created = await createTemporary(tokenA, taskId, 'account.env', 'A=1')
    const credentialId = created.body.credentialId as number

    const closed = await rpc('task/close', { id: taskId }, tokenA)
    expect(closed.response.status).toBe(200)
    const row = await target.one<{ envText: string; deletedAt: number | null }>(
      'SELECT "envText","deletedAt" FROM "credentials" WHERE "id"=$1',
      [credentialId],
    )
    expect(row?.envText).toBe('')
    expect(Number(row?.deletedAt)).toBeGreaterThan(0)
    const file = await target.one<{ content: string; sizeBytes: number }>(
      'SELECT "content","sizeBytes" FROM "credentialFiles" WHERE "credentialId"=$1',
      [credentialId],
    )
    expect(file?.content).toBe('')
    expect(Number(file?.sizeBytes)).toBe(0)
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    expect(taskRow?.credentialIds).toContain(credentialId)
    expect((await rpc('credential/get', { id: credentialId }, tokenA)).response.status).toBe(404)
  })

  it('allows duplicate names and validates content bounds', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const first = await createTemporary(tokenA, taskId, 'secret.env', 'A=1')
    const second = await createTemporary(tokenA, taskId, 'secret.env', 'A=2')
    expect(first.response.status).toBe(200)
    expect(second.response.status).toBe(200)
    expect(first.body.credentialId).not.toBe(second.body.credentialId)

    expect((await createTemporary(tokenA, taskId, 'empty.env', '')).response.status).toBe(400)
    expect(
      (await createTemporary(tokenA, taskId, 'bad.env', '!!!', 'base64')).response.status,
    ).toBe(400)
    const tooLarge = 'x'.repeat(100 * 1024 + 1)
    expect((await createTemporary(tokenA, taskId, 'big.env', tooLarge)).response.status).toBe(400)

    // 关闭的任务不接受新凭证
    const otherTaskId = await createTask(tokenA, repoId, 'Closed')
    await rpc('task/close', { id: otherTaskId }, tokenA)
    expect((await createTemporary(tokenA, otherTaskId, 'late.env', 'A=1')).response.status).toBe(
      409,
    )
  })

  it('applies id-keyed upsertFiles/removeFiles on persistent credentials in both handlers', async () => {
    const created = await rpc(
      'credential/create',
      {
        scope: 'personal',
        name: 'Persistent',
        files: [{ name: 'id_rsa', content: 'key-v1', contentEncoding: 'utf8' }],
      },
      tokenA,
    )
    expect(created.response.status).toBe(200)
    const credentialId = created.body.id as number
    const detail = await rpc('credential/get', { id: credentialId }, tokenA)
    const file = detail.body.files[0] as { id: number; name: string }
    expect(file.name).toBe('id-rsa')
    expect((await rpc('credential/reveal', { id: credentialId }, tokenA)).body.files[0].id).toBe(
      file.id,
    )

    // 有 id 改内容（保留 id）
    await rpc(
      'credential/update',
      {
        id: credentialId,
        upsertFiles: [{ id: file.id, content: 'key-v2', contentEncoding: 'utf8' }],
      },
      tokenA,
    )
    let revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    expect(revealed.body.files[0]).toMatchObject({ id: file.id, name: 'id-rsa', content: 'key-v2' })

    // 有 id 改名（不重传内容）
    await rpc(
      'credential/update',
      { id: credentialId, upsertFiles: [{ id: file.id, name: 'id-rsa.pem' }] },
      tokenA,
    )
    revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    expect(revealed.body.files[0]).toMatchObject({ id: file.id, name: 'id-rsa.pem' })

    // save 新增（无 id 按规范化名 upsert）
    await rpc(
      'credential/update',
      {
        id: credentialId,
        upsertFiles: [{ name: 'config.json', content: '{}', contentEncoding: 'utf8' }],
      },
      tokenA,
    )
    revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    const config = revealed.body.files.find(
      (item: { name: string }) => item.name === 'config.json',
    ) as { id: number }
    expect(config).toBeTruthy()
    expect(revealed.body.files).toHaveLength(2)

    // content 无 contentEncoding / 同请求重复 id / 两个无 id 同名 / 改名撞名 / files 与增量互斥
    expect(
      (
        await rpc(
          'credential/update',
          { id: credentialId, upsertFiles: [{ id: config.id, content: 'x' }] },
          tokenA,
        )
      ).body.code,
    ).toBe('InvalidParams')
    expect(
      (
        await rpc(
          'credential/update',
          {
            id: credentialId,
            upsertFiles: [
              { id: config.id, content: 'a', contentEncoding: 'utf8' },
              { id: config.id, content: 'b', contentEncoding: 'utf8' },
            ],
          },
          tokenA,
        )
      ).body.code,
    ).toBe('InvalidParams')
    expect(
      (
        await rpc(
          'credential/update',
          {
            id: credentialId,
            upsertFiles: [
              { name: 'a.txt', content: 'x', contentEncoding: 'utf8' },
              { name: 'a.txt', content: 'y', contentEncoding: 'utf8' },
            ],
          },
          tokenA,
        )
      ).body.code,
    ).toBe('InvalidParams')
    expect(
      (
        await rpc(
          'credential/update',
          { id: credentialId, upsertFiles: [{ id: config.id, name: 'id-rsa.pem' }] },
          tokenA,
        )
      ).body.code,
    ).toBe('InvalidParams')
    expect(
      (await rpc('credential/update', { id: credentialId, files: [], upsertFiles: [] }, tokenA))
        .body.code,
    ).toBe('InvalidParams')

    // 按 id 删除
    await rpc('credential/update', { id: credentialId, removeFiles: [{ id: config.id }] }, tokenA)
    revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    expect(revealed.body.files).toHaveLength(1)
  })

  it('ignores description credential mentions while human comments declare them', async () => {
    const repoId = await createRepo(tokenA)
    const taskA = await createTask(tokenA, repoId, 'A')
    const taskB = await createTask(tokenA, repoId, 'B')
    const other = await createTemporary(tokenA, taskB, 'other.env', 'B=1')
    const otherId = other.body.credentialId as number

    // 跨任务 mention：在任务 A 引用任务 B 的凭证 → 拒绝整条评论
    const cross = await rpc(
      'comment/create',
      { taskId: taskA, content: `请用 [other](mention://credential/${otherId})` },
      tokenA,
    )
    expect(cross.response.status).toBe(400)
    expect(cross.body.code).toBe('InvalidParams')

    // 已删持久凭证 mention → 整条评论失败
    const persistent = await rpc(
      'credential/create',
      { scope: 'personal', name: 'Deleted' },
      tokenA,
    )
    const persistentId = persistent.body.id as number
    await rpc('credential/delete', { id: persistentId }, tokenA)
    const deletedMention = await rpc(
      'comment/create',
      { taskId: taskA, content: `[gone](mention://credential/${persistentId})` },
      tokenA,
    )
    expect(deletedMention.response.status).toBe(400)
    expect(deletedMention.body.code).toBe('InvalidParams')

    // 不存在的凭证 id → 拒绝
    const missing = await rpc(
      'comment/create',
      { taskId: taskA, content: '[x](mention://credential/999999)' },
      tokenA,
    )
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')

    // task/create description 引用其他任务凭证 → 描述不声明，任务仍可创建
    const taskCreate = await rpc(
      'task/create',
      { repoId, title: 'C', description: `[other](mention://credential/${otherId})` },
      tokenA,
    )
    expect(taskCreate.response.status).toBe(200)
    const createdRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskCreate.body.id as number],
    )
    expect(createdRow?.credentialIds).toEqual([])

    // 描述引用凭证 → 不声明；human 评论 @ 才声明
    const mentionTarget = await rpc(
      'credential/create',
      { scope: 'personal', name: 'Descriptor target' },
      tokenA,
    )
    const mentionTargetId = mentionTarget.body.id as number
    const updated = await rpc(
      'task/update',
      { id: taskA, description: `[t](mention://credential/${mentionTargetId})` },
      tokenA,
    )
    expect(updated.response.status).toBe(200)
    const afterUpdate = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskA],
    )
    expect(afterUpdate?.credentialIds).not.toContain(mentionTargetId)
    const ok = await rpc(
      'comment/create',
      { taskId: taskA, content: `[t](mention://credential/${mentionTargetId})` },
      tokenA,
    )
    expect(ok.response.status).toBe(200)
    const afterComment = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskA],
    )
    expect(afterComment?.credentialIds).toContain(mentionTargetId)
  })

  it('requires explicit ownership and supports personal/team/task scopes', async () => {
    expect((await rpc('credential/create', { name: 'no-scope' }, tokenA)).response.status).toBe(400)
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const personal = await rpc('credential/create', { name: 'p', scope: 'personal' }, tokenA)
    expect(personal.body).toMatchObject({ scope: 'personal', teamId: null, taskId: null })
    const team = await rpc('credential/create', { name: 't', scope: 'team', teamId: 1 }, tokenA)
    expect(team.body).toMatchObject({ scope: 'team', teamId: 1 })
    const task = await createTemporary(tokenA, taskId, 'temp.env', 'A=1')
    expect(task.body.credentialId).toBeGreaterThan(0)
    const list = await rpc('credential/list', {}, tokenA)
    const scopes = (list.body.items as Array<{ scope: string }>).map((item) => item.scope)
    expect(scopes).toContain('personal')
    expect(scopes).toContain('team')
    expect(scopes).toContain('task')
    expect(
      (await rpc('credential/create', { name: 'x', scope: 'personal', teamId: 1 }, tokenA)).response
        .status,
    ).toBe(400)
  })

  it('authorizes and revokes a personal credential on a task', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const created = await rpc('credential/create', { name: 'auth', scope: 'personal' }, tokenA)
    const credentialId = created.body.id as number
    expect(
      (await rpc('task/authorizeCredential', { taskId, credentialId }, tokenA)).response.status,
    ).toBe(200)
    const items = (await rpc('task/getCredentials', { id: taskId }, tokenA)).body.items as Array<{
      id: number
      source: string
    }>
    expect(items).toEqual([expect.objectContaining({ id: credentialId, source: 'personal' })])
    expect(
      (await rpc('task/revokeCredential', { taskId, credentialId }, tokenA)).response.status,
    ).toBe(200)
    expect((await rpc('task/getCredentials', { id: taskId }, tokenA)).body.items).toEqual([])
    expect((await rpc('credential/usage', { credentialId }, tokenA)).response.status).toBe(200)
    expect((await rpc('credential/usage', { credentialId, taskId }, tokenA)).response.status).toBe(
      400,
    )
  })

  it('team member can manage a team credential (not only creator/owner)', async () => {
    await target.client.query(
      'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES (1,$1,1,1) ON CONFLICT DO NOTHING',
      [userB],
    )
    const created = await rpc(
      'credential/create',
      { name: 'member-managed', scope: 'team', teamId: 1 },
      tokenA,
    )
    expect(created.response.status).toBe(200)
    const updated = await rpc(
      'credential/update',
      { id: created.body.id, name: 'member-renamed' },
      tokenB,
    )
    expect(updated.response.status).toBe(200)
    expect(updated.body.name).toBe('member-renamed')
    expect('canManage' in updated.body).toBe(false)
  })

  it('credential usage falls back to snapshots for a deleted agent/computer', async () => {
    const created = await rpc('credential/create', { name: 'usage', scope: 'personal' }, tokenA)
    const credentialId = Number(created.body.id)
    const computer = await rpc('computer/create', { name: 'usage computer' }, tokenA)
    const computerId = Number(computer.body.computerId)
    const agent = await rpc(
      'agent/create',
      { name: 'snapshot-agent', computerId, runtimeType: 'claude' },
      tokenA,
    )
    const agentId = Number(agent.body.id)
    await target.client.query('UPDATE "agents" SET "name"=$1, "deletedAt"=1 WHERE "id"=$2', [
      'snapshot-agent #' + agentId,
      agentId,
    ])
    await target.client.query('UPDATE "computers" SET "name"=$1, "deletedAt"=1 WHERE "id"=$2', [
      'usage computer #' + computerId,
      computerId,
    ])
    await target.client.query(
      `INSERT INTO "auditEvents" ("action","targetType","targetId","targetName","actorType","actorUserId","actorAgentId","actorTaskId","actorName","outcome","after","createdAt")
       VALUES ('daemon/credential/materialize','credential',$1,'usage','agent',1,$2,1,'Snapshot Agent','success',$3,1)`,
      [String(credentialId), agentId, JSON.stringify({ computerId })],
    )

    const usage = await rpc('credential/usage', { credentialId }, tokenA)
    expect(usage.body.items[0]).toMatchObject({
      agentId,
      agentName: 'Snapshot Agent',
      computerId,
      computerName: null,
    })
  })

  it('superadmin can no longer list/read a deleted credential', async () => {
    const created = await rpc('credential/create', { name: 'gone', scope: 'personal' }, tokenA)
    const credentialId = created.body.id as number
    await rpc('credential/delete', { id: credentialId }, tokenA)

    const list = await rpc('credential/list', {}, superToken)
    const ids = (list.body.items as Array<Record<string, unknown>>).map((item) => Number(item.id))
    expect(ids).not.toContain(credentialId)
    for (const item of list.body.items as Array<Record<string, unknown>>)
      expect(item).not.toHaveProperty('deleted')
    for (const method of ['credential/get', 'credential/reveal']) {
      const res = await rpc(method, { id: credentialId }, superToken)
      expect(res.response.status).toBe(404)
      expect(res.body.code).toBe('ObjectNotFound')
    }
    const usage = await rpc('credential/usage', { credentialId }, superToken)
    expect(usage.response.status).toBe(404)
    expect(usage.body.code).toBe('ObjectNotFound')
  })

  it('rejects authorizing an already deleted credential', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const created = await rpc('credential/create', { name: 'gone', scope: 'personal' }, tokenA)
    const credentialId = Number(created.body.id)
    await rpc('credential/delete', { id: credentialId }, tokenA)

    const authorized = await rpc('task/authorizeCredential', { taskId, credentialId }, tokenA)
    expect(authorized.response.status).toBe(404)
    expect(authorized.body.code).toBe('ObjectNotFound')
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    expect(taskRow?.credentialIds).not.toContain(credentialId)
  })

  it('deletes a credential and hides it from task declarations', async () => {
    const repoId = await createRepo(tokenA)
    const taskId = await createTask(tokenA, repoId)
    const created = await rpc('credential/create', { name: 'delete-me', scope: 'personal' }, tokenA)
    const credentialId = created.body.id as number
    await rpc('task/authorizeCredential', { taskId, credentialId }, tokenA)
    await rpc('credential/delete', { id: credentialId }, tokenA)

    const visible = (await rpc('task/getCredentials', { id: taskId }, tokenA)).body.items as Array<{
      id: number
    }>
    expect(visible).toEqual([])
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    expect(taskRow?.credentialIds).toContain(credentialId)
    const credentialRow = await target.one<{ deletedAt: number | null; envText: string }>(
      'SELECT "deletedAt","envText" FROM "credentials" WHERE "id"=$1',
      [credentialId],
    )
    expect(Number(credentialRow?.deletedAt)).toBeGreaterThan(0)
    expect(credentialRow?.envText).toBe('')
    const nameRow = await target.one<{ name: string }>(
      'SELECT "name" FROM "credentials" WHERE "id"=$1',
      [credentialId],
    )
    expect(nameRow?.name).toBe('delete-me')
  })
})

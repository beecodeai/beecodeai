import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const PROGRAM_HEADERS = (token: string) => ({ authorization: `Program ${token}` })

let root = ''
let target: OpenTestDatabase
let server: Server
let base = ''
let ownerToken = ''
let otherToken = ''
let ownerId = 0
let otherId = 0
let ownerTeamId = 0
let otherTeamId = 0
let ownerRepoId = 0
let otherRepoId = 0
let secondTeamId = 0
let secondRepoId = 0

async function rpc(method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

async function createProgramToken(name: string, token = ownerToken): Promise<string> {
  const created = await rpc('programToken/create', { name }, humanHeaders(token))
  expect(created.status).toBe(200)
  const value = created.body.token
  if (typeof value !== 'string') throw new Error('missing token')
  return value
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'program-token-'))
  target = await openTestDatabase('program_token')
  ownerToken = await seedHumanSession(target.database, 'program-owner', { isSuperAdmin: true })
  otherToken = await seedHumanSession(target.database, 'program-other', { isSuperAdmin: false })
  const idByLabel = async (label: string) => {
    const row = await target.one<{ id: number }>(
      'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
      [`${label}-%`],
    )
    if (!row) throw new Error(`missing user ${label}`)
    return Number(row.id)
  }
  ownerId = await idByLabel('program-owner')
  otherId = await idByLabel('program-other')
  const teamOf = async (userId: number) => {
    const row = await target.one<{ id: number }>(
      'SELECT "id" FROM "teams" WHERE "ownerUserId" = $1 AND "name" LIKE \'personal-%\' ORDER BY "id" LIMIT 1',
      [userId],
    )
    if (!row) throw new Error('missing personal team')
    return Number(row.id)
  }
  ownerTeamId = await teamOf(ownerId)
  otherTeamId = await teamOf(otherId)
  const [ownerRepo] = await target
    .query<{ id: number }>(
      'INSERT INTO "repos" ("name","repoType","teamId","createdAt","updatedAt") VALUES ($1,$2,$3,1,1) RETURNING "id"',
      ['Owner Repo', 'git', ownerTeamId],
    )
    .then((rows) => rows)
  const [otherRepo] = await target
    .query<{ id: number }>(
      'INSERT INTO "repos" ("name","repoType","teamId","createdAt","updatedAt") VALUES ($1,$2,$3,1,1) RETURNING "id"',
      ['Other Repo', 'git', otherTeamId],
    )
    .then((rows) => rows)
  if (!ownerRepo || !otherRepo) throw new Error('failed to seed repos')
  ownerRepoId = Number(ownerRepo.id)
  otherRepoId = Number(otherRepo.id)
  // 第二个可读团队/库：task/update 换团队用例（放在任何可见性查询之前，避开 1 秒缓存）。
  const [secondTeam] = await target.query<{ id: number }>(
    'INSERT INTO "teams" ("ownerUserId","name","description","createdAt","updatedAt") VALUES ($1,$2,$3,1,1) RETURNING "id"',
    [ownerId, '第二个团队', ''],
  )
  if (!secondTeam) throw new Error('failed to seed second team')
  secondTeamId = Number(secondTeam.id)
  const [secondRepo] = await target.query<{ id: number }>(
    'INSERT INTO "repos" ("name","repoType","teamId","createdAt","updatedAt") VALUES ($1,$2,$3,1,1) RETURNING "id"',
    ['第二个库', 'git', secondTeamId],
  )
  if (!secondRepo) throw new Error('failed to seed second repo')
  secondRepoId = Number(secondRepo.id)
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  const deps = createServerDependencies(target.database, {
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

describe('program token: lifecycle', () => {
  it('creates, lists, reveals and revokes; revoked token stops working', async () => {
    const token = await createProgramToken('CI 回写')
    expect(token).toMatch(/^bcpt\.[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/)
    // 库里只有摘要与密文：不存明文 token，secretEnc 是 enc: 前缀的密文。
    const stored = await target.one<{ hashLength: number; secretEnc: string; leaked: string }>(
      `SELECT length(encode("secretHash", 'hex')) AS "hashLength", "secretEnc",
              (SELECT count(*)::text FROM "programTokens" WHERE "secretEnc" LIKE '%' || $1 || '%') AS leaked
         FROM "programTokens" WHERE "id" = 1`,
      [token],
    )
    expect(stored?.hashLength).toBe(64)
    expect(stored?.secretEnc.startsWith('enc:')).toBe(true)
    expect(stored?.leaked).toBe('0')
    const listed = await rpc('programToken/list', {}, humanHeaders(ownerToken))
    expect(listed.body.items).toHaveLength(1)
    const revealed = await rpc('programToken/reveal', { id: 1 }, humanHeaders(ownerToken))
    expect(revealed.body.token).toBe(token)
    const revoked = await rpc('programToken/revoke', { id: 1 }, humanHeaders(ownerToken))
    expect(revoked.status).toBe(200)
    const after = await rpc('programToken/list', {}, humanHeaders(ownerToken))
    expect(after.body.items).toHaveLength(0)
    const call = await rpc('task/list', {}, PROGRAM_HEADERS(token))
    expect(call.status).toBe(401)
    expect(call.body.code).toBe('ProgramTokenInvalid')
  })

  it('maps a duplicate active name to ObjectAlreadyExists', async () => {
    await createProgramToken('同名')
    const duplicate = await rpc('programToken/create', { name: '同名' }, humanHeaders(ownerToken))
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.code).toBe('ObjectAlreadyExists')
  })

  it('rejects a disabled owner token', async () => {
    const token = await createProgramToken('停用 owner')
    await target.client.query('UPDATE "users" SET "status" = $1 WHERE "id" = $2', [
      'disabled',
      ownerId,
    ])
    const call = await rpc('task/list', {}, PROGRAM_HEADERS(token))
    expect(call.status).toBe(401)
  })
})

describe('program token: whitelist and signature', () => {
  it('allows task/create and signs the event with the token', async () => {
    const token = await createProgramToken('GitHub 轮询')
    const created = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '来自程序' },
      PROGRAM_HEADERS(token),
    )
    expect(created.status).toBe(200)
    expect(created.body.created).toBe(true)
    const taskId = Number(created.body.id)
    const events = await rpc('task/getEvents', { taskId }, humanHeaders(ownerToken))
    const item = (events.body.items as Array<Record<string, unknown>>)[0]
    expect(item?.authorType).toBe('programToken')
    expect(item?.authorDisplayName).toBe('GitHub 轮询')
    expect(item?.programTokenOwnerUserId).toBe(ownerId)
    expect(item?.programTokenId).toBe(1)
  })

  it('denies non-whitelisted methods even for the owner-superadmin token', async () => {
    const token = await createProgramToken('越权')
    for (const method of ['user/list', 'credential/list', 'programToken/list', 'auth/me']) {
      const call = await rpc(method, {}, PROGRAM_HEADERS(token))
      expect(call.status, method).toBe(403)
      expect(call.body.code, method).toBe('ProgramScopeDenied')
    }
  })

  it('denies public methods too', async () => {
    const token = await createProgramToken('公开方法')
    const call = await rpc('auth/logout', {}, PROGRAM_HEADERS(token))
    expect(call.status).toBe(403)
    expect(call.body.code).toBe('ProgramScopeDenied')
  })

  it('is cross-team scoped: another user token cannot read the task', async () => {
    const ownerProgram = await createProgramToken('owner 程序')
    const created = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: 'owner 任务' },
      PROGRAM_HEADERS(ownerProgram),
    )
    const otherProgram = await createProgramToken('other 程序', otherToken)
    const call = await rpc('task/get', { id: created.body.id }, PROGRAM_HEADERS(otherProgram))
    expect(call.status).toBe(403)
    const comment = await rpc(
      'comment/create',
      { taskId: created.body.id, content: '越权评论' },
      PROGRAM_HEADERS(otherProgram),
    )
    expect(comment.status).toBe(403)
  })
})

describe('program token: idempotency', () => {
  const key = 'https://github.com/o/r/pull/9#discussion_r1'

  it('returns the same task for a repeated key and does not key task_created', async () => {
    const token = await createProgramToken('幂等')
    const first = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '幂等任务', externalSourceKey: key },
      PROGRAM_HEADERS(token),
    )
    const second = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '幂等任务', externalSourceKey: key },
      PROGRAM_HEADERS(token),
    )
    expect(first.body.created).toBe(true)
    expect(second.body.created).toBe(false)
    expect(second.body.id).toBe(first.body.id)
    const events = await rpc('task/getEvents', { taskId: first.body.id }, humanHeaders(ownerToken))
    const items = events.body.items as Array<Record<string, unknown>>
    expect(items).toHaveLength(1)
    expect(items[0]?.externalSourceKey).toBeUndefined()
  })

  it('returns one task for two concurrent creates with the same key', async () => {
    const token = await createProgramToken('并发任务')
    const results = await Promise.all([
      rpc(
        'task/create',
        { repoId: ownerRepoId, title: '并发', externalSourceKey: key },
        PROGRAM_HEADERS(token),
      ),
      rpc(
        'task/create',
        { repoId: ownerRepoId, title: '并发', externalSourceKey: key },
        PROGRAM_HEADERS(token),
      ),
    ])
    expect(results.map((item) => item.status)).toEqual([200, 200])
    expect(new Set(results.map((item) => item.body.id)).size).toBe(1)
    const rows = await target.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM "tasks" WHERE "externalSourceKey" = $1',
      [key],
    )
    expect(rows[0]?.count).toBe('1')
  })

  it('returns the same comment for a repeated key, including concurrently', async () => {
    const token = await createProgramToken('幂等评论')
    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '评论幂等' },
      PROGRAM_HEADERS(token),
    )
    const taskId = Number(task.body.id)
    const first = await rpc(
      'comment/create',
      { taskId, content: '第一条', externalSourceKey: 'gh:comment:1' },
      PROGRAM_HEADERS(token),
    )
    const second = await rpc(
      'comment/create',
      { taskId, content: '第一条', externalSourceKey: 'gh:comment:1' },
      PROGRAM_HEADERS(token),
    )
    expect(first.body.created).toBe(true)
    expect(second.body.created).toBe(false)
    expect(second.body.id).toBe(first.body.id)
    const concurrent = await Promise.all([
      rpc(
        'comment/create',
        { taskId, content: '第三条', externalSourceKey: 'gh:comment:2' },
        PROGRAM_HEADERS(token),
      ),
      rpc(
        'comment/create',
        { taskId, content: '第三条', externalSourceKey: 'gh:comment:2' },
        PROGRAM_HEADERS(token),
      ),
    ])
    expect(concurrent.map((item) => item.status)).toEqual([200, 200])
    expect(new Set(concurrent.map((item) => item.body.id)).size).toBe(1)
    const rows = await target.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM "taskEvents" WHERE "taskId" = $1 AND "externalSourceKey" = $2',
      [taskId, 'gh:comment:2'],
    )
    expect(rows[0]?.count).toBe('1')
  })
})

describe('program token: field guards', () => {
  it('denies credential grants, privileged toggles and reject with pointer', async () => {
    const token = await createProgramToken('守卫')
    const withCredentials = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '带凭证', credentialIds: [1] },
      PROGRAM_HEADERS(token),
    )
    expect(withCredentials.status).toBe(403)
    expect(withCredentials.body.code).toBe('ProgramScopeDenied')

    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '守卫任务' },
      PROGRAM_HEADERS(token),
    )
    const taskId = Number(task.body.id)
    const credentialMention = await rpc(
      'comment/create',
      { taskId, content: '看 [凭证](mention://credential/1)' },
      PROGRAM_HEADERS(token),
    )
    expect(credentialMention.status).toBe(403)
    const privileged = await rpc(
      'comment/create',
      { taskId, content: '开特权', workflowAction: 'enter-privileged' },
      PROGRAM_HEADERS(token),
    )
    expect(privileged.status).toBe(403)
    const events = await rpc('task/getEvents', { taskId }, humanHeaders(ownerToken))
    const eventId = Number((events.body.items as Array<Record<string, unknown>>)[0]?.id)
    const reject = await rpc(
      'comment/create',
      {
        taskId,
        content: '退回',
        workflowAction: 'reject',
        reactionToEventId: eventId,
      },
      PROGRAM_HEADERS(token),
    )
    expect(reject.status).toBe(403)
    expect(reject.body.code).toBe('ProgramScopeDenied')
  })
})

describe('program token: task/update placement', () => {
  it('moves an unstarted task to another readable team and repo', async () => {
    const token = await createProgramToken('移动任务')
    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '待移动' },
      PROGRAM_HEADERS(token),
    )
    const moved = await rpc(
      'task/update',
      { id: task.body.id, teamId: secondTeamId, repoId: secondRepoId },
      PROGRAM_HEADERS(token),
    )
    expect(moved.status).toBe(200)
    expect(moved.body.teamId).toBe(secondTeamId)
    expect(moved.body.repoId).toBe(secondRepoId)
  })
})

describe('program token: audit', () => {
  it('records the token on audited actions', async () => {
    const token = await createProgramToken('审计程序')
    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '审计任务' },
      PROGRAM_HEADERS(token),
    )
    const setOwner = await rpc(
      'task/setOwner',
      { id: task.body.id, userId: ownerId },
      PROGRAM_HEADERS(token),
    )
    expect(setOwner.status).toBe(200)
    const audit = await rpc(
      'audit/list',
      { action: 'task/setOwner', limit: 5 },
      humanHeaders(ownerToken),
    )
    const row = (audit.body.items as Array<Record<string, unknown>>)[0]
    expect(row?.actorProgramTokenId).toBe(1)
    expect(String(row?.actorName)).toBe('审计程序（程序）')
    expect(row?.actorUserId).toBe(ownerId)
  })
})
async function uploadAsProgram(
  token: string,
  name: string,
): Promise<{ id: string; attachmentRef: string }> {
  const form = new FormData()
  form.set('file', new File([Buffer.from('hello')], name, { type: 'text/plain' }))
  const response = await fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers: PROGRAM_HEADERS(token),
    body: form,
  })
  expect(response.status).toBe(200)
  return (await response.json()) as { id: string; attachmentRef: string }
}

describe('program token: workflow idempotency', () => {
  it('keeps reaction and confirm idempotent by key and does not re-advance', async () => {
    const token = await createProgramToken('流程幂等')
    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '流程任务' },
      humanHeaders(ownerToken),
    )
    const taskId = Number(task.body.id)
    const humanComment = await rpc(
      'comment/create',
      { taskId, content: '可以被回复的评论' },
      humanHeaders(ownerToken),
    )
    const targetEventId = Number(humanComment.body.id)
    const reaction = {
      taskId,
      content: '👍',
      reactionToEventId: targetEventId,
      externalSourceKey: 'reaction:1',
    }
    const firstReaction = await rpc('comment/create', reaction, PROGRAM_HEADERS(token))
    const secondReaction = await rpc('comment/create', reaction, PROGRAM_HEADERS(token))
    expect(firstReaction.body.created).toBe(true)
    expect(secondReaction.body.created).toBe(false)
    expect(secondReaction.body.id).toBe(firstReaction.body.id)

    const confirm = {
      taskId,
      content: '确认实施',
      workflowAction: 'confirm',
      externalSourceKey: 'confirm:1',
    }
    const firstConfirm = await rpc('comment/create', confirm, PROGRAM_HEADERS(token))
    const secondConfirm = await rpc('comment/create', confirm, PROGRAM_HEADERS(token))
    expect(firstConfirm.body.created).toBe(true)
    expect(secondConfirm.body.created).toBe(false)
    expect(secondConfirm.body.id).toBe(firstConfirm.body.id)
    const after = await rpc('task/get', { id: taskId }, humanHeaders(ownerToken))
    expect(after.body.workflowStage).toBe('developing')
    const rows = await target.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM "taskEvents" WHERE "taskId" = $1 AND "externalSourceKey" = $2',
      [taskId, 'confirm:1'],
    )
    expect(rows[0]?.count).toBe('1')
  })
})

describe('program token: management audit', () => {
  it('audits create/reveal/revoke and excludes list', async () => {
    const token = await createProgramToken('管理审计')
    const tokenId = Number(token.split('.')[1])
    await rpc('programToken/reveal', { id: tokenId }, humanHeaders(ownerToken))
    await rpc('programToken/revoke', { id: tokenId }, humanHeaders(ownerToken))
    for (const action of ['programToken/create', 'programToken/reveal', 'programToken/revoke']) {
      const audit = await rpc('audit/list', { action, limit: 5 }, humanHeaders(ownerToken))
      const row = (audit.body.items as Array<Record<string, unknown>>)[0]
      expect(row?.action, action).toBe(action)
      expect(row?.targetType, action).toBe('programToken')
      expect(row?.targetId, action).toBe(String(tokenId))
      expect(row?.actorUserId, action).toBe(ownerId)
      expect(row?.actorProgramTokenId, action).toBeNull()
      expect(row?.actorName, action).toBe('Test Human')
    }
    const listed = await rpc(
      'audit/list',
      { action: 'programToken/list', limit: 5 },
      humanHeaders(ownerToken),
    )
    expect(listed.body.items).toHaveLength(0)
  })
})

describe('program token: projection and duplicate attachments', () => {
  it('program getEvents has program author and empty fileAccessPaths', async () => {
    const token = await createProgramToken('投影')
    const file = await uploadAsProgram(token, 'doc.md')
    const task = await rpc(
      'task/create',
      { repoId: ownerRepoId, title: '投影任务', description: `见 [doc](${file.attachmentRef})` },
      PROGRAM_HEADERS(token),
    )
    const events = await rpc('task/getEvents', { taskId: task.body.id }, PROGRAM_HEADERS(token))
    const item = (events.body.items as Array<Record<string, unknown>>)[0]
    expect(item?.authorType).toBe('programToken')
    expect(item?.authorDisplayName).toBe('投影')
    expect(item?.programTokenOwnerUserId).toBe(ownerId)
    expect(item?.fileAccessPaths).toEqual([])
  })

  it('claims duplicate-request attachments to the existing task/comment', async () => {
    const token = await createProgramToken('附件幂等')
    const first = await uploadAsProgram(token, 'a.txt')
    const task = await rpc(
      'task/create',
      {
        repoId: ownerRepoId,
        title: '附件任务',
        description: `见 [a](${first.attachmentRef})`,
        externalSourceKey: 'att:task:1',
      },
      PROGRAM_HEADERS(token),
    )
    const second = await uploadAsProgram(token, 'b.txt')
    const duplicateTask = await rpc(
      'task/create',
      {
        repoId: ownerRepoId,
        title: '附件任务',
        description: `见 [b](${second.attachmentRef})`,
        externalSourceKey: 'att:task:1',
      },
      PROGRAM_HEADERS(token),
    )
    expect(duplicateTask.body.created).toBe(false)
    const taskRows = await target.query<{ taskId: string | null }>(
      'SELECT "taskId" FROM "attachments" WHERE "id" = ANY($1::int[]) ORDER BY "id"',
      [[Number(first.id), Number(second.id)]],
    )
    expect(taskRows.map((row) => Number(row.taskId))).toEqual([
      Number(task.body.id),
      Number(task.body.id),
    ])

    const commentFile = await uploadAsProgram(token, 'c.txt')
    const comment = await rpc(
      'comment/create',
      {
        taskId: task.body.id,
        content: `见 [c](${commentFile.attachmentRef})`,
        externalSourceKey: 'att:comment:1',
      },
      PROGRAM_HEADERS(token),
    )
    const duplicateFile = await uploadAsProgram(token, 'd.txt')
    const duplicateComment = await rpc(
      'comment/create',
      {
        taskId: task.body.id,
        content: `见 [d](${duplicateFile.attachmentRef})`,
        externalSourceKey: 'att:comment:1',
      },
      PROGRAM_HEADERS(token),
    )
    expect(duplicateComment.body.created).toBe(false)
    expect(duplicateComment.body.id).toBe(comment.body.id)
    const commentRows = await target.query<{ taskId: string | null }>(
      'SELECT "taskId" FROM "attachments" WHERE "id" = ANY($1::int[]) ORDER BY "id"',
      [[Number(commentFile.id), Number(duplicateFile.id)]],
    )
    expect(commentRows.map((row) => Number(row.taskId))).toEqual([
      Number(task.body.id),
      Number(task.body.id),
    ])
  })
})

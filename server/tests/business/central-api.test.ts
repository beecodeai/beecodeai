import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { decodeDaemonInstallConfig } from '../../src/daemon-install-config.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let db: ServerDatabase
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string
const attachmentComputerToken = `2147483000.${Buffer.alloc(32, 0xa1).toString('base64url')}`

function computerToken(computerId: number, byte: number): string {
  return `${computerId}.${Buffer.alloc(32, byte).toString('base64url')}`
}

async function _enrollComputer(computerId: number, byte: number): Promise<string> {
  const token = computerToken(computerId, byte)
  await target.client.query('UPDATE "computers" SET "tokenHash"=$1 WHERE "id"=$2', [
    computerTokenHash(token),
    computerId,
  ])
  await encryptSeededSecrets(target.database.orm)
  return token
}

/** fetch 不允许覆盖 Host 头；用它模拟"管理员用的不是本机地址"的访问。 */
function rpcWithHost(
  host: string,
  method: string,
  params: unknown = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(params)
    const req = request(
      {
        host: '127.0.0.1',
        port: Number(new URL(base).port),
        path: `/api/${method}`,
        method: 'POST',
        headers: {
          host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...humanHeaders(humanToken),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk as Buffer))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

function rawAttachmentRef(value: unknown): string {
  const ref = String(value)
  expect(ref).toMatch(/^mention:\/\/attachment\/[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  return ref.slice('mention://attachment/'.length)
}

function _storedAttachmentPath(attachment: { attachmentRef: string; createdAt: number }): string {
  const relative = rawAttachmentRef(attachment.attachmentRef)
  const date = new Date(attachment.createdAt).toISOString().slice(0, 10).replaceAll('-', '')
  return `${date}/${relative}`
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'central-api-'))
  target = await openTestDatabase('central_api')
  db = target.database
  humanToken = await seedHumanSession(db, 'central-api')
  const router = createRouter()
  router.register('test/constraint', async (_ctx, params) => {
    const kind = (params as { kind?: string }).kind
    if (kind === 'unique') {
      await target.client.query(
        "CREATE TABLE IF NOT EXISTS constraint_unique(value TEXT UNIQUE); INSERT INTO constraint_unique VALUES('x'); INSERT INTO constraint_unique VALUES('x')",
      )
    } else if (kind === 'foreign-key') {
      await target.client.query(
        'CREATE TABLE IF NOT EXISTS constraint_parent(id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS constraint_child(parent_id INTEGER REFERENCES constraint_parent(id)); INSERT INTO constraint_child VALUES(1)',
      )
    } else if (kind === 'check') {
      await target.client.query(
        'CREATE TABLE IF NOT EXISTS constraint_check(value INTEGER CHECK(value > 0)); INSERT INTO constraint_check VALUES(-1)',
      )
    } else if (kind === 'not-null') {
      await target.client.query(
        'CREATE TABLE IF NOT EXISTS constraint_not_null(value TEXT NOT NULL); INSERT INTO constraint_not_null VALUES(NULL)',
      )
    } else {
      const error = new Error('could not obtain lock') as Error & {
        code: string
      }
      error.code = '55P03'
      throw error
    }
    return {}
  })
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...humanHeaders(humanToken),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
function _uploadAttachment(form: FormData) {
  return fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers: humanHeaders(humanToken),
    body: form,
  })
}
async function _getAttachment(path: string, range?: string) {
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt")
     VALUES (2147483000,1,'Attachment reader',$1,1,1)
     ON CONFLICT ("id") DO UPDATE SET "tokenHash"=EXCLUDED."tokenHash"`,
    [computerTokenHash(attachmentComputerToken)],
  )
  await encryptSeededSecrets(target.database.orm)
  return fetch(`${base}/api/attachment/${path}`, {
    headers: {
      authorization: `Computer ${attachmentComputerToken}`,
      ...(range ? { range } : {}),
    },
  })
}

describe('central business HTTP API', () => {
  it('stores a Human task read watermark and rejects events outside that task waterline', async () => {
    const repo = (
      await rpc('repo/create', {
        teamId: 1,
        name: 'Read state repo',
        repoType: 'git',
        gitUrl: 'git@example/read-state.git',
      })
    ).body
    const first = (await rpc('task/create', { repoId: repo.id, title: 'First' })).body
    const second = (await rpc('task/create', { repoId: repo.id, title: 'Second' })).body
    const firstEventId = Number((await rpc('task/get', { id: first.id })).body.lastEventId)
    const secondEventId = Number((await rpc('task/get', { id: second.id })).body.lastEventId)
    await rpc('comment/create', { taskId: first.id, content: 'New activity' })
    const latestFirstEventId = Number((await rpc('task/get', { id: first.id })).body.lastEventId)

    expect(
      (await rpc('task/markReadThrough', { taskId: first.id, eventId: secondEventId })).body,
    ).toEqual(expect.objectContaining({ code: 'InvalidParams' }))
    expect(
      (await rpc('task/markReadThrough', { taskId: first.id, eventId: latestFirstEventId + 1 }))
        .body,
    ).toEqual(expect.objectContaining({ code: 'InvalidParams' }))

    const firstRead = (
      await rpc('task/markReadThrough', { taskId: first.id, eventId: latestFirstEventId })
    ).body
    expect(firstRead).toEqual({
      taskId: first.id,
      lastReadEventId: latestFirstEventId,
      lastReadEventAt: expect.any(Number),
    })
    expect(
      (await rpc('task/markReadThrough', { taskId: first.id, eventId: firstEventId })).body,
    ).toEqual(firstRead)
    expect((await rpc('task/get', { id: first.id })).body).toEqual(
      expect.objectContaining({
        lastReadEventId: latestFirstEventId,
        lastReadEventAt: firstRead.lastReadEventAt,
      }),
    )
    expect((await rpc('task/list')).body.items).toContainEqual(
      expect.objectContaining({
        id: first.id,
        lastReadEventId: latestFirstEventId,
        lastReadEventAt: firstRead.lastReadEventAt,
      }),
    )
  })

  it('projects the task description onto task_created and exposes createdEventId', async () => {
    const repo = (
      await rpc('repo/create', {
        teamId: 1,
        name: 'Brief repo',
        repoType: 'git',
        gitUrl: 'git@example/brief.git',
      })
    ).body as { id: number }
    const task = (
      await rpc('task/create', {
        repoId: repo.id,
        title: 'Brief',
        description: 'v1',
      })
    ).body as { id: number; createdEventId: number | null }
    expect(task.createdEventId).toBeGreaterThan(0)

    type EventRow = { id: number; type: string; content?: string }
    const first = (await rpc('task/getEvents', { taskId: task.id })).body as { items: EventRow[] }
    const created = first.items.find((event) => event.type === 'task_created')
    expect(created).toMatchObject({ id: task.createdEventId, content: 'v1' })

    // 改描述只改任务行：事件 id/条数不变，读时正文变成新值。
    const updated = (await rpc('task/update', { id: task.id, description: 'v2' })).body as {
      createdEventId: number | null
    }
    expect(updated.createdEventId).toBe(task.createdEventId)
    const second = (await rpc('task/getEvents', { taskId: task.id })).body as { items: EventRow[] }
    expect(second.items.find((event) => event.type === 'task_created')).toMatchObject({
      id: task.createdEventId,
      content: 'v2',
    })
    expect(second.items).toHaveLength(first.items.length)
    expect(second.items.at(-1)?.id).toBe(first.items.at(-1)?.id)

    // 列表不返回创建事件 id（详情/CLI 才需要）。
    const list = (await rpc('task/list')).body as { items: Array<Record<string, unknown>> }
    expect(list.items.find((item) => item.id === task.id)).not.toHaveProperty('createdEventId')

    // 空描述不注入 content，但 createdEventId 仍指向创建事件。
    const empty = (await rpc('task/create', { repoId: repo.id, title: 'Empty', description: '' }))
      .body as { id: number; createdEventId: number | null }
    const emptyEvents = (await rpc('task/getEvents', { taskId: empty.id })).body as {
      items: EventRow[]
    }
    const emptyCreated = emptyEvents.items.find((event) => event.type === 'task_created')
    expect(emptyCreated).not.toHaveProperty('content')
    expect(empty.createdEventId).toBe(emptyCreated?.id)
  })

  it('creates reactions bound to an existing Task Event and rejects invalid ones', async () => {
    const repo = (
      await rpc('repo/create', {
        teamId: 1,
        name: 'Reaction repo',
        repoType: 'git',
        gitUrl: 'git@example/reaction.git',
      })
    ).body
    const task = (
      await rpc('task/create', { repoId: repo.id, title: 'Reaction', description: '任务描述' })
    ).body
    const other = (await rpc('task/create', { repoId: repo.id, title: 'Other' })).body
    const comment = (await rpc('comment/create', { taskId: task.id, content: 'target' })).body
    const wakeTask = vi.spyOn(deps.coordinator, 'wakeTask')
    wakeTask.mockClear()

    const reaction = await rpc('comment/create', {
      taskId: task.id,
      content: '👍',
      reactionToEventId: comment.id,
    })
    expect(reaction.response.status).toBe(200)
    expect(reaction.body).toMatchObject({
      id: expect.any(Number),
      taskId: task.id,
      content: '👍',
      reactionToEventId: comment.id,
    })
    // 与 comment 相同：事务提交后全量广播唤醒该任务
    expect(wakeTask).toHaveBeenCalledWith(task.id)

    const events = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(events.at(-1)).toMatchObject({
      type: 'reaction',
      content: '👍',
      reactionToEventId: comment.id,
      authorType: 'user',
    })

    // 长度只决定事件类型：8 bytes 及以下落轻回复，9 bytes 以上落回复评论（保留指针）
    const atLimit = await rpc('comment/create', {
      taskId: task.id,
      content: '👍🏻',
      reactionToEventId: comment.id,
    })
    expect(atLimit.response.status).toBe(200)
    expect(atLimit.body).toMatchObject({ content: '👍🏻', reactionToEventId: comment.id })
    const overLimit = await rpc('comment/create', {
      taskId: task.id,
      content: '👍🏻a',
      reactionToEventId: comment.id,
    })
    expect(overLimit.response.status).toBe(200)
    expect(overLimit.body).toMatchObject({ content: '👍🏻a', reactionToEventId: comment.id })
    const tooLong = await rpc('comment/create', {
      taskId: task.id,
      content: '👍🏻👍🏻',
      reactionToEventId: comment.id,
    })
    expect(tooLong.response.status).toBe(200)
    expect(tooLong.body).toMatchObject({ content: '👍🏻👍🏻', reactionToEventId: comment.id })
    const longReplyEvents = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(longReplyEvents.find((event) => event.id === tooLong.body.id)).toMatchObject({
      type: 'comment',
      reactionToEventId: comment.id,
    })
    const blank = await rpc('comment/create', {
      taskId: task.id,
      content: '   ',
      reactionToEventId: comment.id,
    })
    expect(blank.response.status).toBe(400)

    // 目标事件必须存在且属于同一 Task
    const foreign = await rpc('comment/create', {
      taskId: other.id,
      content: '👍',
      reactionToEventId: comment.id,
    })
    expect(foreign.response.status).toBe(400)
    expect(foreign.body.code).toBe('InvalidParams')
    const missing = await rpc('comment/create', {
      taskId: task.id,
      content: '👍',
      reactionToEventId: 999999,
    })
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')

    // 目标类型限制：轻回复没有独立卡片，不能回复；任务创建是任务描述卡，可以回复。
    const reactionToReaction = await rpc('comment/create', {
      taskId: task.id,
      content: '👍',
      reactionToEventId: reaction.body.id,
    })
    expect(reactionToReaction.response.status).toBe(400)
    expect(reactionToReaction.body.code).toBe('InvalidParams')
    expect(String(reactionToReaction.body.message)).toContain('不能回复轻回复')
    const taskCreated = events.find((event) => event.type === 'task_created')
    if (!taskCreated) throw new Error('task_created event missing')
    // 任务创建事件就是任务描述，可以回复；轻回复与回复评论都保留指针。
    const reactionToTaskCreated = await rpc('comment/create', {
      taskId: task.id,
      content: '👍',
      reactionToEventId: taskCreated.id,
    })
    expect(reactionToTaskCreated.response.status).toBe(200)
    expect(reactionToTaskCreated.body).toMatchObject({ reactionToEventId: taskCreated.id })
    const replyToTaskCreated = await rpc('comment/create', {
      taskId: task.id,
      content: '回复任务创建',
      reactionToEventId: taskCreated.id,
    })
    expect(replyToTaskCreated.response.status).toBe(200)
    expect(replyToTaskCreated.body).toMatchObject({ reactionToEventId: taskCreated.id })
    const createdReplyEvents = (await rpc('task/getEvents', { taskId: task.id })).body
      .items as Array<Record<string, unknown>>
    expect(
      createdReplyEvents.find((event) => event.id === reactionToTaskCreated.body.id),
    ).toMatchObject({ type: 'reaction', reactionToEventId: taskCreated.id })
    expect(
      createdReplyEvents.find((event) => event.id === replyToTaskCreated.body.id),
    ).toMatchObject({ type: 'comment', reactionToEventId: taskCreated.id })

    // 与流程动作 / 成员指令互斥（附件不再互斥：回复可以带附件）
    for (const extra of [
      { workflowAction: 'request-review' },
      { agentChanges: [{ action: 'pause_agent', agentId: 1 }] },
    ]) {
      const result = await rpc('comment/create', {
        taskId: task.id,
        content: '👍',
        reactionToEventId: comment.id,
        ...extra,
      })
      expect(result.response.status).toBe(400)
      expect(result.body.code).toBe('InvalidParams')
    }
    wakeTask.mockRestore()
  })

  it('soft deletes a Repo, closes its Task, and hides it from active lists', async () => {
    const repo = (
      await rpc('repo/create', {
        teamId: 1,
        name: 'Delete me',
        repoType: 'git',
        gitUrl: 'git@example/delete-me.git',
      })
    ).body
    const task = (await rpc('task/create', { repoId: repo.id, title: 'Will close' })).body
    const deleted = await rpc('repo/delete', { id: repo.id })
    expect(deleted.response.status).toBe(200)
    expect((await rpc('repo/list')).body.items).not.toContainEqual(
      expect.objectContaining({ id: repo.id }),
    )
    // 软删=不存在：读入口 404、列表剔除；RepoDeleted 业务码保留
    expect((await rpc('repo/get', { id: repo.id })).response.status).toBe(404)
    expect((await rpc('task/get', { id: task.id })).response.status).toBe(404)
    expect(
      (await rpc('task/list', { repoId: repo.id, limit: 50 })).body.items as unknown[],
    ).toHaveLength(0)
    expect((await rpc('task/reopen', { id: task.id })).body.code).toBe('RepoDeleted')
    expect((await rpc('task/create', { repoId: repo.id, title: 'blocked' })).body.code).toBe(
      'ObjectNotFound',
    )
  })
  it('sets Task pinning per user without changing business updatedAt and remains idempotent', async () => {
    await rpc('repo/create', {
      teamId: 1,
      name: 'Pin repo',
      repoType: 'git',
      gitUrl: 'git@example/pin.git',
    })
    const created = (await rpc('task/create', { repoId: 1, title: 'Pinned Task' })).body
    const businessUpdatedAt = (await rpc('task/get', { id: created.id })).body.updatedAt

    const pinned = await rpc('task/setPinned', { id: created.id, pinned: true })
    expect(pinned.response.status).toBe(200)
    expect(typeof pinned.body.pinnedAt).toBe('number')
    // 最小投影不含 updatedAt：用 task/get 断言置顶没有改业务 updatedAt。
    expect((await rpc('task/get', { id: created.id })).body.updatedAt).toBe(businessUpdatedAt)
    const pinnedAt = pinned.body.pinnedAt
    const repeated = await rpc('task/setPinned', { id: created.id, pinned: true })
    expect(repeated.response.status).toBe(200)
    expect(repeated.body.pinnedAt).toBe(pinnedAt)
    expect((await rpc('task/get', { id: created.id })).body.updatedAt).toBe(businessUpdatedAt)

    const unpinned = await rpc('task/setPinned', { id: created.id, pinned: false })
    expect(unpinned.body.pinnedAt).toBeNull()
    expect((await rpc('task/get', { id: created.id })).body.updatedAt).toBe(businessUpdatedAt)

    await rpc('task/setPinned', { id: created.id, pinned: true })
    const closed = await rpc('task/close', { id: created.id })
    expect(closed.body).toMatchObject({ status: 'closed' })

    // 关闭即取消 per-user 置顶；重新打开后不自动恢复。
    expect((await rpc('task/get', { id: created.id })).body.pinnedAt).toBeNull()
    const reopened = await rpc('task/reopen', { id: created.id })
    expect(reopened.body).toMatchObject({ status: 'open' })
    expect((await rpc('task/get', { id: created.id })).body.pinnedAt).toBeNull()
  })

  it('maps real PostgreSQL constraint and lock failures to stable non-500 RPC errors', async () => {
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

  it('creates computers and serves a contract-correct daemon install config by id', async () => {
    const { response, body } = await rpc('computer/create', {
      name: "Boss's laptop",
    })
    expect(response.status).toBe(200)
    expect(body.computerId).toEqual(expect.any(Number))
    expect(body.daemonInstallConfig).toBeUndefined()
    // 制品目录指向不存在的路径、且未配置部署代号：仍 200，命令与 buildId 都为 null。
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_DIR', join(root, 'missing-artifacts'))
    vi.stubEnv('BEECODEAI_SERVER_DEPLOYMENT', '')
    const installed = await rpc('computer/installConfig', {
      id: body.computerId,
    })
    expect(installed.response.status).toBe(200)
    expect(installed.body).toEqual({
      computerId: body.computerId,
      expiresAt: expect.any(Number),
      buildId: null,
      installOptions: [
        {
          // 测试请求来自 127.0.0.1（本机地址）：安装命令不能写它，改用部署配置的 daemon 地址。
          serverUrl: 'http://server.tailnet.test:9630',
          daemonInstallConfig: expect.stringMatching(/^beecodeai_[A-Za-z0-9_-]+$/),
          installCommand: null,
        },
      ],
    })
    const payload = String(installed.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      serverUrl: installed.body.installOptions[0].serverUrl,
      computerId: installed.body.computerId,
      enrollmentCode: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/),
    })
    expect((await rpc('computer/list')).body).toMatchObject({
      items: [
        {
          name: "Boss's laptop",
          reachability: 'unknown',
          lastSeenAt: null,
        },
      ],
    })
    expect(JSON.stringify((await rpc('computer/get', { id: body.computerId })).body)).not.toContain(
      'lastReportSeq',
    )
  })

  it('keeps the request origin in install config when it is reachable from another machine', async () => {
    const created = await rpc('computer/create', { name: 'Lan admin' })
    const installed = await rpcWithHost('203.0.113.9:9630', 'computer/installConfig', {
      id: created.body.computerId,
    })
    expect(installed.status).toBe(200)
    expect(installed.body.installOptions[0].serverUrl).toBe('http://203.0.113.9:9630')
    const payload = String(installed.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toMatchObject({
      serverUrl: 'http://203.0.113.9:9630',
    })
  })

  it('lists every configured address, default first, with one config code per address', async () => {
    const created = await rpc('computer/create', { name: 'Multi address' })
    const configured = [
      'http://192.168.1.20:9630',
      'http://100.64.0.10:9630',
      // 与默认项重复：只留一项。
      'http://server.tailnet.test:9630',
    ]
    ;(deps as { publicUrls: string[] }).publicUrls = configured
    const installed = await rpc('computer/installConfig', { id: created.body.computerId })
    expect(installed.response.status).toBe(200)

    const options = installed.body.installOptions as Array<{
      serverUrl: string
      daemonInstallConfig: string
      installCommand: { posix: string; windows: string } | null
    }>
    expect(options.map((option) => option.serverUrl)).toEqual([
      'http://server.tailnet.test:9630',
      'http://192.168.1.20:9630',
      'http://100.64.0.10:9630',
    ])

    const codes = options.map((option) => {
      const decoded = decodeDaemonInstallConfig(option.daemonInstallConfig)
      expect(decoded).toMatchObject({
        serverUrl: option.serverUrl,
        computerId: created.body.computerId,
        enrollmentCode: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/),
      })
      return decoded?.enrollmentCode
    })
    // 同一个注册码，只换地址。
    expect(new Set(codes).size).toBe(1)
  })

  it('returns an install command when artifact and deployment exist', async () => {
    const buildId = '20260918000000-0123456789ab'
    const artifactRoot = join(root, 'artifacts')
    mkdirSync(join(artifactRoot, buildId), { recursive: true })
    writeFileSync(
      join(artifactRoot, buildId, 'metadata.json'),
      `${JSON.stringify({ schemaVersion: 2, buildId, gitSha: 'a'.repeat(40), createdAt: 1, files: [] })}\n`,
    )
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_DIR', artifactRoot)
    vi.stubEnv('BEECODEAI_SERVER_DEPLOYMENT', 'v7')
    const created = await rpc('computer/create', { name: 'Deployment command' })
    const installed = await rpc('computer/installConfig', {
      id: created.body.computerId,
    })
    expect(installed.response.status).toBe(200)
    expect(installed.body.buildId).toBe(buildId)
    expect(installed.body.installOptions[0].installCommand).toEqual({
      posix: expect.stringContaining('http://server.tailnet.test:9630/install.sh'),
      windows: expect.stringContaining('http://server.tailnet.test:9630/install.ps1'),
    })
    const command = installed.body.installOptions[0].installCommand as {
      posix: string
      windows: string
    }
    expect(command.posix).toContain("--config 'beecodeai_")
    expect(command.posix).not.toContain('--deployment')
    expect(command.posix).not.toContain('--build')
    expect(command.windows).toContain('-UseBasicParsing')
    expect(command.windows).not.toContain('--deployment')
  })

  it('returns the canonical 410 status for an expired enrollment code', async () => {
    const computerId = (await rpc('computer/create', { name: 'Expired enrollment' })).body
      .computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(installed.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    const config = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    await target.client.query('UPDATE "computers" SET "enrollmentExpiresAt"=$1 WHERE "id"=$2', [
      Date.now() - 1,
      computerId,
    ])
    const response = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.enrollmentCode}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId }),
    })
    expect(response.status).toBe(410)
    expect(await response.json()).toEqual({
      code: 'EnrollmentCodeExpired',
      message: '注册码已过期',
    })
  })

  it('rotates the Computer token on every enrollment and rejects the stale token', async () => {
    const disconnect = vi.spyOn(deps.daemonTunnel, 'disconnect')
    const computerId = (await rpc('computer/create', { name: 'Token identity' })).body
      .computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(installed.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    const config = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    const enroll = async (enrollmentCode: string) => {
      const response = await fetch(`${base}/api/daemon/computer/enroll`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${enrollmentCode}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ computerId }),
      })
      expect(response.status).toBe(200)
      return (await response.json()) as { computerToken: string }
    }
    const first = await enroll(config.enrollmentCode)
    expect(disconnect).toHaveBeenCalledWith(computerId)
    const retry = await enroll(config.enrollmentCode)
    expect(disconnect).toHaveBeenCalledTimes(2)
    expect(first.computerToken).toMatch(new RegExp(`^${computerId}\\.[A-Za-z0-9_-]{43}$`))
    expect(retry.computerToken).not.toBe(first.computerToken)
    const storedEnrollment = await target.client.query(
      'SELECT "enrollmentCode" FROM "computers" WHERE "id"=$1',
      [computerId],
    )
    // SEC-01：落库的是密文，不再等于明文注册码；功能正确性由上面的 enroll 链路覆盖。
    expect(String(storedEnrollment.rows[0]?.enrollmentCode)).toMatch(/^enc:aes:/)

    await target.client.query('UPDATE "computers" SET "enrollmentExpiresAt"=$1 WHERE "id"=$2', [
      Date.now() - 1,
      computerId,
    ])
    const reinstalled = await rpc('computer/installConfig', { id: computerId })
    const reencoded = String(reinstalled.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    const reconfig = JSON.parse(Buffer.from(reencoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    expect(reconfig.enrollmentCode).not.toBe(config.enrollmentCode)
    expect((await enroll(reconfig.enrollmentCode)).computerToken).not.toBe(retry.computerToken)
    // Enroll 成功即旧 token 失效：旧 token 不能再通过电脑认证。
    const stale = await fetch(`${base}/api/daemon/computer/heartbeat`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${first.computerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId, instanceId: 'stale' }),
    })
    expect(stale.status).toBe(401)
  })

  it('reports ComputerDeleted before validating a deleted Computer enrollment code', async () => {
    const computerId = (await rpc('computer/create', { name: 'Deleted enrollment' })).body
      .computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(installed.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    const config = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    expect((await rpc('computer/delete', { id: computerId })).response.status).toBe(200)
    const response = await fetch(`${base}/api/daemon/computer/enroll`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.enrollmentCode}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ computerId }),
    })
    expect(await response.json()).toMatchObject({
      code: 'ComputerDeleted',
      data: { computerId },
    })
  })

  it('derives Computer reachability from the execution transport, not heartbeat freshness', async () => {
    const computerId = (await rpc('computer/create', { name: 'Reachability' })).body
      .computerId as number
    // 执行通道可达：即使 lastSeenAt 很旧也仍是 online（不再按心跳新鲜度算）。
    await target.client.query('UPDATE "computers" SET "lastSeenAt"=$1 WHERE id=$2', [
      Date.now() - 999_999,
      computerId,
    ])
    expect((await rpc('computer/get', { id: computerId })).body).toMatchObject({
      reachability: 'online',
    })

    // 从未见过：unknown（offline 的判定由 computer-reachability 单测覆盖）。
    await target.client.query('UPDATE "computers" SET "lastSeenAt"=NULL WHERE id=$1', [computerId])
    expect((await rpc('computer/get', { id: computerId })).body).toMatchObject({
      reachability: 'unknown',
    })
  })

  it('projects registered Computer platform and architecture canonically', async () => {
    const computerId = (await rpc('computer/create', { name: 'Platform projection' })).body
      .computerId as number
    await target.client.query('UPDATE "computers" SET "platform"=$1,"arch"=$2 WHERE id=$3', [
      'darwin',
      'arm64',
      computerId,
    ])

    expect((await rpc('computer/get', { id: computerId })).body).toMatchObject({
      platform: 'macos',
      arch: 'arm64',
    })
    expect((await rpc('computer/list')).body.items).toContainEqual(
      expect.objectContaining({
        id: computerId,
        platform: 'macos',
        arch: 'arm64',
      }),
    )
    expect(
      (
        await rpc('computer/rename', {
          id: computerId,
          name: 'Renamed platform',
        })
      ).body,
    ).toMatchObject({
      platform: 'macos',
      arch: 'arm64',
    })
  })

  it('rejects external runtime and ignores legacy script without storing or returning it', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const external = await rpc('agent/create', {
      name: 'Fixture agent external',

      computerId: computer,
      runtimeType: 'external',
    })
    expect(external.response.status).toBe(400)
    expect(external.body.code).toBe('InvalidParams')
    for (const incomplete of [
      { id: 'missing-computer', runtimeType: 'claude' },
      { id: 'missing-runtime', computerId: computer },
    ]) {
      const rejected = await rpc('agent/create', incomplete)
      expect(rejected.response.status).toBe(400)
      expect(rejected.body.code).toBe('InvalidParams')
    }
    const created = await rpc('agent/create', {
      name: 'Fixture agent managed',

      computerId: computer,
      runtimeType: 'claude',
      message_delivery_script: 'legacy-secret',
    })
    expect(created.response.status).toBe(200)
    expect(JSON.stringify(created.body)).not.toContain('message_delivery_script')
    expect(JSON.stringify((await rpc('agent/list')).body)).not.toContain('message_delivery_script')
    expect(
      (
        await target.query<{ name: string }>(
          `SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='agents'`,
        )
      ).map((row) => row.name),
    ).not.toContain('message_delivery_script')
  })

  it('updates Agent description, provider, and order together', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('modelProvider/create', {
      name: 'Fixture provider p1',
      apiKey: 'one',
      anthropicUrl: 'https://p1.example.test',
      models: [{ id: 'model-one' }],
    })
    await rpc('modelProvider/create', {
      name: 'Fixture provider p2',
      apiKey: 'two',
      anthropicUrl: 'https://p2.example.test',
      models: [{ id: 'model-two' }],
    })
    await rpc('agent/create', {
      name: 'Fixture agent update-agent',

      computerId: computer,
      runtimeType: 'claude',
      providerId: 1,
      modelId: 'model-one',
      modelApi: 'anthropic.messages',
      description: 'before',
      order: 1,
    })

    const updated = await rpc('agent/update', {
      id: 1,
      description: 'after',
      providerId: 2,
      modelId: 'model-two',
      order: 4,
    })
    expect(updated.response.status).toBe(200)
    expect(updated.body).toMatchObject({
      id: 1,
      description: 'after',
      providerId: 2,
      order: 4,
    })
    expect((await rpc('agent/get', { id: 1 })).body).toMatchObject({
      description: 'after',
      providerId: 2,
      order: 4,
    })
    expect((await rpc('agent/list')).body).toMatchObject({
      items: [
        expect.objectContaining({
          id: 1,
          description: 'after',
          providerId: 2,
          order: 4,
        }),
      ],
    })
  })

  it('restricts builtin models to default and normalizes reasoning effort for no-provider Agents', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number

    const rejected = await rpc('agent/create', {
      name: 'Fixture agent builtin claude',
      computerId: computer,
      runtimeType: 'claude',
      providerId: null,
      builtinModel: 'some-model',
      reasoningEffort: 'high',
    })
    expect(rejected.response.status).toBe(400)
    expect(rejected.body.code).toBe('InvalidParams')

    const created = await rpc('agent/create', {
      name: 'Fixture agent builtin default',
      computerId: computer,
      runtimeType: 'claude',
      providerId: null,
      builtinModel: '',
      reasoningEffort: 'high',
    })
    expect(created.response.status).toBe(200)
    expect(created.body.reasoningEffort).toBeNull()

    const codebuddy = await rpc('agent/create', {
      name: 'Fixture agent builtin codebuddy',
      computerId: computer,
      runtimeType: 'codebuddy',
      providerId: null,
      builtinModel: 'model-a',
    })
    expect(codebuddy.response.status).toBe(200)
    expect(codebuddy.body.builtinModel).toBe('model-a')

    const updated = await rpc('agent/update', {
      id: created.body.id,
      reasoningEffort: 'low',
    })
    expect(updated.response.status).toBe(200)
    expect(updated.body.reasoningEffort).toBeNull()
  })

  it('supports Antigravity concrete builtin model and normalizes builtin reasoning effort', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number

    const rejectedNullBuiltin = await rpc('agent/create', {
      name: 'Fixture agent antigravity null builtin',
      computerId: computer,
      runtimeType: 'antigravity',
      providerId: null,
      builtinModel: null,
    })
    expect(rejectedNullBuiltin.response.status).toBe(400)

    const created = await rpc('agent/create', {
      name: 'Fixture agent antigravity builtin',
      computerId: computer,
      runtimeType: 'antigravity',
      providerId: null,
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })

    const defaultModel = await rpc('agent/create', {
      name: 'Fixture agent antigravity default',
      computerId: computer,
      runtimeType: 'antigravity',
      providerId: null,
      builtinModel: '',
      reasoningEffort: 'medium',
    })
    expect(defaultModel.response.status).toBe(200)
    expect(defaultModel.body.reasoningEffort).toBeNull()

    const blankEffort = await rpc('agent/create', {
      name: 'Fixture agent antigravity blank effort',
      computerId: computer,
      runtimeType: 'antigravity',
      providerId: null,
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: '   ',
    })
    expect(blankEffort.response.status).toBe(200)
    expect(blankEffort.body.reasoningEffort).toBeNull()

    const codebuddy = await rpc('agent/create', {
      name: 'Fixture agent codebuddy effort',
      computerId: computer,
      runtimeType: 'codebuddy',
      providerId: null,
      builtinModel: 'model-a',
      reasoningEffort: 'high',
    })
    expect(codebuddy.response.status).toBe(200)
    expect(codebuddy.body.reasoningEffort).toBeNull()

    const id = created.body.id
    const effortOnly = await rpc('agent/update', { id, reasoningEffort: 'high' })
    expect(effortOnly.response.status).toBe(200)
    expect(effortOnly.body).toMatchObject({
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: 'high',
    })

    const blankUpdate = await rpc('agent/update', { id, reasoningEffort: '  ' })
    expect(blankUpdate.response.status).toBe(200)
    expect(blankUpdate.body.reasoningEffort).toBeNull()

    const toDefault = await rpc('agent/update', { id, builtinModel: '' })
    expect(toDefault.response.status).toBe(200)
    expect(toDefault.body.builtinModel).toBe('')
    expect(toDefault.body.reasoningEffort).toBeNull()

    const toConcrete = await rpc('agent/update', {
      id,
      builtinModel: 'gemini-4-neon',
      reasoningEffort: 'medium',
    })
    expect(toConcrete.response.status).toBe(200)
    expect(toConcrete.body).toMatchObject({
      builtinModel: 'gemini-4-neon',
      reasoningEffort: 'medium',
    })

    const modelChangedWithoutEffort = await rpc('agent/update', {
      id,
      builtinModel: 'gemini-4-carbon',
    })
    expect(modelChangedWithoutEffort.response.status).toBe(200)
    expect(modelChangedWithoutEffort.body.builtinModel).toBe('gemini-4-carbon')
    expect(modelChangedWithoutEffort.body.reasoningEffort).toBeNull()
  })

  it('enforces immutable Agent and canonical Repo identities', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    expect(
      (
        await rpc('agent/create', {
          name: 'Fixture agent a1',

          computerId: computer,
          runtimeType: 'claude',
        })
      ).response.status,
    ).toBe(200)
    const otherComputer = (await rpc('computer/create', { name: 'Other' })).body
      .computerId as number
    const immutable = await rpc('agent/update', {
      id: 1,
      computerId: otherComputer,
    })
    expect(immutable.response.status).toBe(409)
    expect(immutable.body.code).toBe('ImmutableField')
    expect(
      (
        await rpc('repo/create', {
          teamId: 1,
          name: 'Fixture repo r1',

          repoType: 'git',
          gitUrl: 'git@example/repo.git',
          localPath: '/bad',
        })
      ).response.status,
    ).toBe(400)
    const windowsLocal = await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo local',
      repoType: 'local_path',
      computerId: computer,
      localPath: 'C:\\work\\repo',
    })
    expect(windowsLocal.response.status).toBe(200)
    expect(windowsLocal.body.localPath).toBe('C:\\work\\repo')
  })

  it('updates local-path Repo localPath and reads it back from get and list', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo local',

      repoType: 'local_path',
      computerId: computer,
      localPath: '/before',
    })

    const update = await rpc('repo/update', {
      id: 1,
      localPath: '/after',
      description: 'after',
    })
    expect(update.response.status).toBe(200)
    expect(update.body).toMatchObject({
      id: 1,
      localPath: '/after',
      description: 'after',
    })

    const get = await rpc('repo/get', { id: 1 })
    expect(get.response.status).toBe(200)
    expect(get.body).toMatchObject({
      id: 1,
      localPath: '/after',
      description: 'after',
    })
    const list = await rpc('repo/list')
    expect(list.response.status).toBe(200)
    expect(list.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 1,
          localPath: '/after',
          description: 'after',
        }),
      ]),
    )

    const relativePath = await rpc('repo/update', {
      id: 1,
      localPath: 'relative',
    })
    expect(relativePath.response.status).toBe(200)
    expect(relativePath.body.localPath).toBe('relative')
    const otherComputer = (await rpc('computer/create', { name: 'Other' })).body
      .computerId as number
    const changedComputer = await rpc('repo/update', {
      id: 1,
      computerId: otherComputer,
    })
    expect(changedComputer.response.status).toBe(200)
    expect(changedComputer.body.computerId).toBe(otherComputer)
  })

  it('accepts but ignores legacy Git Repo host Computer fields', async () => {
    const first = (await rpc('computer/create', { name: 'Git host 1' })).body.computerId as number
    const second = (await rpc('computer/create', { name: 'Git host 2' })).body.computerId as number
    const created = await rpc('repo/create', {
      teamId: 1,
      name: 'Hosted Git repo',
      repoType: 'git',
      gitUrl: 'https://github.com/acme/repo.git',
      computerId: first,
    })
    expect(created.response.status).toBe(200)
    expect(created.body.computerId).toBeNull()
    const updated = await rpc('repo/update', {
      id: created.body.id,
      computerId: second,
    })
    expect(updated.response.status).toBe(200)
    expect(updated.body.computerId).toBeNull()
  })

  it('creates git Repos and keeps repoType immutable', async () => {
    const created = await rpc('repo/create', {
      teamId: 1,
      name: 'Temporary workspace',
      repoType: 'git',
      gitUrl: 'https://example.test/workspace.git',
    })
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      repoType: 'git',
      gitUrl: 'https://example.test/workspace.git',
      localPath: null,
      subdirectory: null,
    })

    const changed = await rpc('repo/update', {
      id: created.body.id,
      repoType: 'local_path',
      computerId: 1,
      localPath: '/tmp/workspace',
    })
    expect(changed.response.status).toBe(409)
    expect(changed.body.code).toBe('ImmutableField')
  })

  it('rejects structured workdir cache values at the Repo API boundary', async () => {
    const create = await rpc('repo/create', {
      teamId: 1,
      name: 'Structured cache repo',
      repoType: 'git',
      gitUrl: 'git@example.com:repo.git',
      workdirCacheJson: { version: 1, entries: [] },
    })
    expect(create.response.status).toBe(400)
    expect(create.body.code).toBe('InvalidParams')

    const valid = await rpc('repo/create', {
      teamId: 1,
      name: 'Text cache repo',
      repoType: 'git',
      gitUrl: 'git@example.com:text.git',
      workdirCacheJson: '{"version":1,"entries":[]}',
    })
    expect(valid.response.status).toBe(200)
    const update = await rpc('repo/update', {
      id: valid.body.id,
      workdirCacheJson: { version: 1, entries: [] },
    })
    expect(update.response.status).toBe(400)
    expect(update.body.code).toBe('InvalidParams')
  })

  it('commits Task events and projection atomically and rejects localPath cross-computer members', async () => {
    const c1 = (await rpc('computer/create', { name: 'C1' })).body.computerId as number
    const c2 = (await rpc('computer/create', { name: 'C2' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent a1',

      computerId: c1,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent a2',

      computerId: c2,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo r1',

      repoType: 'local_path',
      computerId: c1,
      localPath: '/repo',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    const mismatch = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(mismatch.response.status).toBe(409)
    expect(mismatch.body.code).toBe('RepoComputerMismatch')
    // 只写正文 @ 不传结构化变更：不再触发跨电脑校验，按引用记录。
    const mentionOnly = await rpc('comment/create', {
      taskId: task.id,
      content: 'please join [@a2](mention://agent/2)',
      attachmentRefs: [],
    })
    expect(mentionOnly.response.status).toBe(200)
    const commentMismatch = await rpc('comment/create', {
      taskId: task.id,
      content: 'please join [@a2](mention://agent/2)',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(commentMismatch.response.status).toBe(409)
    expect(commentMismatch.body.code).toBe('RepoComputerMismatch')
    // 成功的那条 @ 引用已落库；跨电脑的显式分配整条回滚，不再多出事件。
    expect(
      (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body.items,
    ).toHaveLength(2)
    expect(
      (
        await rpc('comment/create', {
          taskId: task.id,
          content: '',
          agentChanges: [{ action: 'assign_agent', agentId: 1 }],
        })
      ).response.status,
    ).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(events.map((event) => event.type)).toEqual(['task_created', 'comment', 'comment'])
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [1],
      lastEventId: events[2]?.id,
    })
  })

  it('manually triggers an unscheduled recurring Task and plans its Session in one transaction', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent a',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (
      await rpc('task/create', {
        repoId: 1,
        title: 'Recurring',
        isRecurring: true,
        recurrenceRule: null,
        dtstart: null,
        recurringAgentIds: [1],
      })
    ).body

    const triggered = await rpc('task/trigger', { id: task.id })
    expect(triggered.response.status).toBe(200)
    expect(triggered.body).toMatchObject({
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
      nextRunAt: null,
      workflowStage: 'developing',
    })
    const events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(events.map((event) => event.type)).toEqual(['task_created', 'task_triggered'])
    expect(events.at(-1)).toMatchObject({
      authorType: 'user',
      agentChanges: expect.arrayContaining([
        { action: 'assign_agent', agentId: 1 },
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: null,
          toAgentId: 1,
        },
        {
          action: 'assign_role',
          role: 'reviewer',
          fromAgentId: null,
          toAgentId: 1,
        },
      ]),
    })
    expect(
      await target.one('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1', [
        task.id,
      ]),
    ).toEqual({ desiredState: 'active' })
    await target.client.query(
      `UPDATE "sessions" SET "lastStatus"='turn_running' WHERE "taskId"=$1 AND "agentId"=1`,
      [task.id],
    )
    const busy = await rpc('task/trigger', { id: task.id })
    expect(busy.response.status).toBe(409)
    expect(busy.body.code).toBe('RunAlreadyActive')
  })

  it('rolls a manually re-triggered recurring Task into a new instance', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent roll',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo roll',
      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (
      await rpc('task/create', {
        repoId: 1,
        title: 'Recurring roll',
        isRecurring: true,
        recurrenceRule: null,
        dtstart: null,
        recurringAgentIds: [1],
      })
    ).body

    const enqueued = vi.spyOn(deps.coordinator, 'enqueueTask').mockResolvedValue()

    const first = await rpc('task/trigger', { id: task.id })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({
      id: task.id,
      status: 'open',
      agentIds: [1],
      workflowStage: 'developing',
    })
    expect(enqueued.mock.calls.map(([id]) => id)).toEqual([task.id])

    await target.client.query(`UPDATE "sessions" SET "lastStatus"='idle' WHERE "taskId"=$1`, [
      task.id,
    ])
    enqueued.mockClear()

    const second = await rpc('task/trigger', { id: task.id })
    expect(second.response.status).toBe(200)
    expect(second.body).toMatchObject({
      status: 'open',
      isRecurring: true,
      agentIds: [1],
      workflowStage: 'developing',
    })
    expect(second.body.id).not.toBe(task.id)
    expect(enqueued.mock.calls.map(([id]) => id)).toEqual([task.id, second.body.id])
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      status: 'closed',
      isRecurring: false,
      nextRunAt: null,
    })
    enqueued.mockRestore()
  })

  it('allows idempotent membership cleanup without revalidating deleted Agents', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent removed',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo repo',
      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    await target.client.query('DELETE FROM "sessions" WHERE "taskId"=$1', [task.id])
    await target.client.query('DELETE FROM "agents" WHERE "id"=1')

    const removed = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'remove_agent', agentId: 1 }],
    })
    expect(removed.response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
  })

  it('does not assign from Human comment mentions unless the client sends agentChanges', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent mentioned',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body

    const comment = await rpc('comment/create', {
      taskId: task.id,
      content: 'please join [@mentioned](mention://agent/1)',
      attachmentRefs: [],
    })
    expect(comment.response.status).toBe(200)

    let events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(events.map((event) => event.type)).toEqual(['task_created', 'comment'])
    expect(events[1]).not.toHaveProperty('agentChanges')
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })

    // 结构化变更由客户端提交；服务端只负责落库与校验。
    const assigned = await rpc('comment/create', {
      taskId: task.id,
      content: 'please join [@mentioned](mention://agent/1)',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(assigned.response.status).toBe(200)
    events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(events[2]).toMatchObject({
      authorType: 'user',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: null,
          toAgentId: 1,
        },
        {
          action: 'assign_role',
          role: 'reviewer',
          fromAgentId: null,
          toAgentId: 1,
        },
      ],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
      lastEventId: events[2]?.id,
    })
  })

  it('records a comment that mentions a missing Agent without changing membership', async () => {
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo missing mention',
      repoType: 'git',
      gitUrl: 'git@example/missing-mention.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Missing mention' })).body

    const comment = await rpc('comment/create', {
      taskId: task.id,
      content: 'please check [@Missing](mention://agent/999999)',
    })

    expect(comment.response.status).toBe(200)
    expect(comment.body).toMatchObject({
      taskId: task.id,
      content: 'please check [@Missing](mention://agent/999999)',
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
  })

  it('handles pure agent-op submissions as one inline comment event and no-op success', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent one',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent two',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo pure-ops',

      repoType: 'git',
      gitUrl: 'git@example/pure-ops.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Pure ops' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const eventsBefore = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 }))
      .body as unknown as { items: Array<Record<string, unknown>> }

    // 有效纯操作：响应是一条空正文、内联 applied changes 的 comment 事件
    const first = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({
      id: eventsBefore.items.length + 1,
      taskId: task.id,
      content: '',
      agentChanges: [
        {
          action: 'pause_agent',
          agentId: 1,
          fromStatus: 'active',
          toStatus: 'paused',
        },
      ],
    })
    // no-op 纯操作（目标已是该状态）：200 + 空对象响应，不写任何事件、任务状态不变
    const noop = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(noop.response.status).toBe(200)
    expect(noop.body).toEqual({})
    const eventsAfter = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 }))
      .body as unknown as { items: Array<Record<string, unknown>> }
    expect(eventsAfter.items).toHaveLength(eventsBefore.items.length + 1)
    expect(eventsAfter.items.at(-1)).toMatchObject({
      type: 'comment',
      content: '',
      agentChanges: first.body.agentChanges,
    })
    // pause 不改变职责：暂停的 Agent 仍是执行者/审查者
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [],
      pausedAgentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
    })
  })

  it('applies only explicit agentChanges on a comment; body mentions are references', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent leaving',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent joining',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo mixed',

      repoType: 'git',
      gitUrl: 'git@example/mixed.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Mixed handover' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })

    // 显式停用 A + 正文 @ 未加入的 B：单事件打包，无中间态
    const mixed = await rpc('comment/create', {
      taskId: task.id,
      content: 'A 停用，由 [@joining](mention://agent/2) 接手',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(mixed.response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 }))
      .body as unknown as { items: Array<Record<string, unknown>> }
    expect(events.items.at(-1)).toMatchObject({
      type: 'comment',
      agentChanges: [
        {
          action: 'pause_agent',
          agentId: 1,
          fromStatus: 'active',
          toStatus: 'paused',
        },
      ],
    })
    // 正文里的 @ 只是引用：不传 assign_agent 就不会把 B 加进来。
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [],
      pausedAgentIds: [1],
    })
  })

  it('rejects comment agentChanges that assign unknown or cross-computer Agents', async () => {
    const computer = (await rpc('computer/create', { name: 'C1' })).body.computerId as number
    await rpc('computer/create', { name: 'C2' })
    await rpc('agent/create', {
      name: 'Fixture agent local',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent remote',

      computerId: 2,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo localpath',

      repoType: 'local_path',
      computerId: computer,
      localPath: '/repo',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Assign guards' })).body

    const missing = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 99 }],
    })
    expect(missing.response.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')

    const mismatch = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(mismatch.response.status).toBe(409)
    expect(mismatch.body.code).toBe('RepoComputerMismatch')

    const local = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(local.response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [1],
      executorAgentId: 1,
    })
  })

  it('applies explicit comment agentChanges atomically with the comment event', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent lead',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent next',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      teamId: 1,
      name: 'Fixture repo atomic',

      repoType: 'git',
      gitUrl: 'git@example/atomic.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Atomic handover' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
  })
})

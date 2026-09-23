import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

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

async function enrollComputer(computerId: number, byte: number): Promise<string> {
  const token = computerToken(computerId, byte)
  await target.client.query('UPDATE "computers" SET "computerToken"=$1 WHERE "id"=$2', [
    token,
    computerId,
  ])
  return token
}

function rawAttachmentRef(value: unknown): string {
  const ref = String(value)
  expect(ref).toMatch(/^mention:\/\/attachment\/[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  return ref.slice('mention://attachment/'.length)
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
function uploadAttachment(form: FormData) {
  return fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers: humanHeaders(humanToken),
    body: form,
  })
}
async function getAttachment(path: string) {
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt")
     VALUES (2147483000,1,'Attachment reader',$1,1,1)
     ON CONFLICT ("id") DO UPDATE SET "computerToken"=EXCLUDED."computerToken"`,
    [attachmentComputerToken],
  )
  return fetch(`${base}/api/attachment/${path}`, {
    headers: { authorization: `Computer ${attachmentComputerToken}` },
  })
}

describe('central business HTTP API', () => {
  it('stores a Human task read watermark and rejects events outside that task waterline', async () => {
    const repo = (
      await rpc('repo/create', {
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

    expect(
      (await rpc('task/markReadThrough', { taskId: first.id, eventId: latestFirstEventId })).body,
    ).toEqual({ taskId: first.id, lastReadEventId: latestFirstEventId })
    expect(
      (await rpc('task/markReadThrough', { taskId: first.id, eventId: firstEventId })).body,
    ).toEqual({ taskId: first.id, lastReadEventId: latestFirstEventId })
    expect((await rpc('task/get', { id: first.id })).body).toEqual(
      expect.objectContaining({ lastReadEventId: latestFirstEventId }),
    )
    expect((await rpc('task/list')).body.items).toContainEqual(
      expect.objectContaining({ id: first.id, lastReadEventId: latestFirstEventId }),
    )
  })

  it('creates reactions bound to an existing Task Event and rejects invalid ones', async () => {
    const repo = (
      await rpc('repo/create', {
        name: 'Reaction repo',
        repoType: 'git',
        gitUrl: 'git@example/reaction.git',
      })
    ).body
    const task = (await rpc('task/create', { repoId: repo.id, title: 'Reaction' })).body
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
      authorType: 'human',
    })

    // 长度校验只在 server：8 bytes 通过、9 bytes / 空白拒绝（批准矩阵）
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
    expect(overLimit.response.status).toBe(400)
    expect(overLimit.body.code).toBe('InvalidParams')
    const tooLong = await rpc('comment/create', {
      taskId: task.id,
      content: '👍🏻👍🏻',
      reactionToEventId: comment.id,
    })
    expect(tooLong.response.status).toBe(400)
    expect(tooLong.body.code).toBe('InvalidParams')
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

    // 与流程动作 / 成员指令 / 附件互斥
    for (const extra of [
      { workflowAction: 'request-review' },
      { agentChanges: [{ action: 'pause_agent', agentId: 1 }] },
      { attachmentRefs: ['x'] },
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
    expect((await rpc('repo/get', { id: repo.id })).body).toEqual(
      expect.objectContaining({
        id: repo.id,
        name: `Delete me #${repo.id}`,
        deletedAt: expect.any(Number),
      }),
    )
    expect((await rpc('task/get', { id: task.id })).body).toEqual(
      expect.objectContaining({ id: task.id, status: 'closed' }),
    )
    expect((await rpc('task/reopen', { id: task.id })).body.code).toBe('RepoDeleted')
    expect((await rpc('task/create', { repoId: repo.id, title: 'blocked' })).body.code).toBe(
      'ObjectNotFound',
    )
  })
  it('sets Task pinning without changing business updatedAt and remains idempotent', async () => {
    await rpc('repo/create', {
      name: 'Pin repo',
      repoType: 'git',
      gitUrl: 'git@example/pin.git',
    })
    const created = (await rpc('task/create', { repoId: 1, title: 'Pinned Task' })).body

    const pinned = await rpc('task/setPinned', {
      id: created.id,
      pinned: true,
    })
    expect(pinned.response.status).toBe(200)
    expect(pinned.body).toMatchObject({
      isPinned: true,
      updatedAt: created.updatedAt,
    })

    const repeated = await rpc('task/setPinned', {
      id: created.id,
      pinned: true,
    })
    expect(repeated.response.status).toBe(200)
    expect(repeated.body).toMatchObject({
      isPinned: true,
      updatedAt: created.updatedAt,
    })

    const unpinned = await rpc('task/setPinned', {
      id: created.id,
      pinned: false,
    })
    expect(unpinned.body).toMatchObject({
      isPinned: false,
      updatedAt: created.updatedAt,
    })

    await rpc('task/setPinned', { id: created.id, pinned: true })
    const closed = await rpc('task/close', { id: created.id })
    expect(closed.body).toMatchObject({ status: 'closed', isPinned: false })

    const closedPinned = await rpc('task/setPinned', {
      id: created.id,
      pinned: true,
    })
    expect(closedPinned.body).toMatchObject({
      status: 'closed',
      isPinned: true,
    })

    const reopened = await rpc('task/reopen', { id: created.id })
    expect(reopened.body).toMatchObject({ status: 'open', isPinned: true })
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
      serverUrl: 'http://server.tailnet.test:9630',
      expiresAt: expect.any(Number),
      daemonInstallConfig: expect.stringMatching(/^beecodeai_[A-Za-z0-9_-]+$/),
      buildId: null,
      installCommand: null,
    })
    const payload = String(installed.body.daemonInstallConfig).slice('beecodeai_'.length)
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      serverUrl: installed.body.serverUrl,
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

  it('returns an install command when artifact and deployment exist', async () => {
    const buildId = '20260918000000-0123456789ab'
    const artifactRoot = join(root, 'artifacts')
    mkdirSync(join(artifactRoot, buildId), { recursive: true })
    writeFileSync(
      join(artifactRoot, buildId, 'metadata.json'),
      `${JSON.stringify({ schemaVersion: 1, buildId, gitSha: 'a'.repeat(40), createdAt: 1, targets: [] })}\n`,
    )
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_DIR', artifactRoot)
    vi.stubEnv('BEECODEAI_SERVER_DEPLOYMENT', 'v7')
    const created = await rpc('computer/create', { name: 'Deployment command' })
    const installed = await rpc('computer/installConfig', {
      id: created.body.computerId,
    })
    expect(installed.response.status).toBe(200)
    expect(installed.body.buildId).toBe(buildId)
    expect(installed.body.installCommand).toEqual({
      posix: expect.stringContaining('http://server.tailnet.test:9630/install.sh'),
      windows: expect.stringContaining('http://server.tailnet.test:9630/install.ps1'),
    })
    const command = installed.body.installCommand as { posix: string; windows: string }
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
    const encoded = String(installed.body.daemonInstallConfig).slice('beecodeai_'.length)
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
      message: 'Enrollment code has expired',
    })
  })

  it('issues one stable Computer token and allows enrollment retries while the code is valid', async () => {
    const computerId = (await rpc('computer/create', { name: 'Token identity' })).body
      .computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(installed.body.daemonInstallConfig).slice('beecodeai_'.length)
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
    const retry = await enroll(config.enrollmentCode)
    expect(first.computerToken).toMatch(new RegExp(`^${computerId}\\.[A-Za-z0-9_-]{43}$`))
    expect(retry.computerToken).toBe(first.computerToken)
    expect(
      await target.client.query(
        'SELECT "enrollmentCode", "enrollmentExpiresAt" FROM "computers" WHERE "id"=$1',
        [computerId],
      ),
    ).toMatchObject({ rows: [{ enrollmentCode: config.enrollmentCode }] })

    await target.client.query('UPDATE "computers" SET "enrollmentExpiresAt"=$1 WHERE "id"=$2', [
      Date.now() - 1,
      computerId,
    ])
    const reinstalled = await rpc('computer/installConfig', { id: computerId })
    const reencoded = String(reinstalled.body.daemonInstallConfig).slice('beecodeai_'.length)
    const reconfig = JSON.parse(Buffer.from(reencoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    expect(reconfig.enrollmentCode).not.toBe(config.enrollmentCode)
    expect((await enroll(reconfig.enrollmentCode)).computerToken).toBe(first.computerToken)
    await expect(
      target.client.query('UPDATE "computers" SET "computerToken"=$1 WHERE "id"=$2', [
        `${computerId + 1}.${'A'.repeat(43)}`,
        computerId,
      ]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'computers_computerToken_identity' })
  })

  it('reports ComputerDeleted before validating a deleted Computer enrollment code', async () => {
    const computerId = (await rpc('computer/create', { name: 'Deleted enrollment' })).body
      .computerId as number
    const installed = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(installed.body.daemonInstallConfig).slice('beecodeai_'.length)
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

  it('derives Computer reachability from the latest Server observation', async () => {
    const computerId = (await rpc('computer/create', { name: 'Reachability' })).body
      .computerId as number
    await target.client.query('UPDATE "computers" SET "lastSeenAt"=$1 WHERE id=$2', [
      Date.now(),
      computerId,
    ])
    expect((await rpc('computer/get', { id: computerId })).body).toMatchObject({
      reachability: 'online',
    })

    await target.client.query('UPDATE "computers" SET "lastSeenAt"=$1 WHERE id=$2', [
      Date.now() - 90_001,
      computerId,
    ])
    expect((await rpc('computer/get', { id: computerId })).body).toMatchObject({
      reachability: 'offline',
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
          name: 'Fixture repo r1',

          repoType: 'git',
          gitUrl: 'git@example/repo.git',
          localPath: '/bad',
        })
      ).response.status,
    ).toBe(400)
    const windowsLocal = await rpc('repo/create', {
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

  it('creates empty Repos and keeps repoType immutable', async () => {
    const created = await rpc('repo/create', {
      name: 'Temporary workspace',
      repoType: 'empty',
    })
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      repoType: 'empty',
      gitUrl: null,
      localPath: null,
      subdirectory: null,
    })

    const changed = await rpc('repo/update', {
      id: created.body.id,
      repoType: 'git',
      gitUrl: 'https://example.test/repo.git',
    })
    expect(changed.response.status).toBe(409)
    expect(changed.body.code).toBe('ImmutableField')
  })

  it('rejects structured workdir cache values at the Repo API boundary', async () => {
    const create = await rpc('repo/create', {
      name: 'Structured cache repo',
      repoType: 'git',
      gitUrl: 'git@example.com:repo.git',
      workdirCacheJson: { version: 1, entries: [] },
    })
    expect(create.response.status).toBe(400)
    expect(create.body.code).toBe('InvalidParams')

    const valid = await rpc('repo/create', {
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
    const commentMismatch = await rpc('comment/create', {
      taskId: task.id,
      content: 'please join [@a2](mention://agent/2)',
      attachmentRefs: [],
    })
    expect(commentMismatch.response.status).toBe(409)
    expect(commentMismatch.body.code).toBe('RepoComputerMismatch')
    expect(
      (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body.items,
    ).toHaveLength(1)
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
    expect(events.map((event) => event.type)).toEqual(['task_created', 'comment'])
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [1],
      lastEventId: events[1]?.id,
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
    expect(events.map((event) => event.type)).toEqual([
      'task_created',
      'task_triggered',
      'agents_updated',
    ])
    expect(events.at(-1)).toMatchObject({
      authorType: 'human',
      changes: expect.arrayContaining([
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

    const first = await rpc('task/trigger', { id: task.id })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({
      id: task.id,
      status: 'open',
      agentIds: [1],
      workflowStage: 'developing',
    })

    await target.client.query(`UPDATE "sessions" SET "lastStatus"='idle' WHERE "taskId"=$1`, [
      task.id,
    ])

    const second = await rpc('task/trigger', { id: task.id })
    expect(second.response.status).toBe(200)
    expect(second.body).toMatchObject({
      status: 'open',
      isRecurring: true,
      agentIds: [1],
      workflowStage: 'developing',
    })
    expect(second.body.id).not.toBe(task.id)
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({ status: 'closed' })
  })

  it('allows idempotent membership cleanup without revalidating deleted Agents', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent removed',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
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

  it('applies Human comment mentions before recording the comment event', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent mentioned',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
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

    const events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(events.map((event) => event.type)).toEqual(['task_created', 'comment'])
    expect(events[1]).toMatchObject({
      authorType: 'human',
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
      lastEventId: events[1]?.id,
    })
  })

  it('records a comment that mentions a missing Agent without changing membership', async () => {
    await rpc('repo/create', {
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

  it('inlines explicit agentChanges and mention auto-assign into one comment event', async () => {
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
        { action: 'assign_agent', agentId: 2 },
        {
          action: 'assign_role',
          role: 'reviewer',
          fromAgentId: 1,
          toAgentId: 2,
        },
        {
          action: 'pause_agent',
          agentId: 1,
          fromStatus: 'active',
          toStatus: 'paused',
        },
      ],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [2],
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

    // 交接：停用 A + 指定 B 为执行者，与评论在同一个事务内原子生效
    const handover = await rpc('comment/create', {
      taskId: task.id,
      content: 'A 收尾，B 接手执行',
      agentChanges: [
        { action: 'pause_agent', agentId: 1 },
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
      ],
    })
    expect(handover.response.status).toBe(200)
    expect(handover.body).toMatchObject({ content: 'A 收尾，B 接手执行' })
    let events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 }))
      .body as unknown as { items: Array<Record<string, unknown>> }
    expect(events.items.at(-1)).toMatchObject({
      type: 'comment',
      authorType: 'human',
      agentChanges: [
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: 1,
          toAgentId: 2,
        },
        {
          action: 'pause_agent',
          agentId: 1,
          fromStatus: 'active',
          toStatus: 'paused',
        },
      ],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [2],
      pausedAgentIds: [1],
      executorAgentId: 2,
    })

    // 空正文 + 纯操作可发送
    const resumeOnly = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect(resumeOnly.response.status).toBe(200)
    expect(resumeOnly.body).toMatchObject({
      content: '',
      agentChanges: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [2, 1],
      pausedAgentIds: [],
    })

    // 显式指令优先：显式 resume A，正文再 @ A 不触发 mention 二次处理
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    const deduped = await rpc('comment/create', {
      taskId: task.id,
      content: '回来 [@lead](mention://agent/1)',
      agentChanges: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect(deduped.response.status).toBe(200)
    events = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 }))
      .body as unknown as { items: Array<Record<string, unknown>> }
    expect(events.items.at(-1)).toMatchObject({
      type: 'comment',
      agentChanges: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [2, 1],
      pausedAgentIds: [],
    })
  })

  it('adds a mentioned nonmember and hands off both roles in the same comment', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent A',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent B',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo paired handoff',
      repoType: 'git',
      gitUrl: 'git@example/paired-handoff.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Paired handoff' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })

    const response = await rpc('comment/create', {
      taskId: task.id,
      content: '请 [@B](mention://agent/2) 接手',
      agentChanges: [
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
      ],
    })

    expect(response.response.status).toBe(200)
    expect(response.body).toMatchObject({
      agentChanges: [
        { action: 'assign_agent', agentId: 2 },
        { action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', fromAgentId: 1, toAgentId: 2 },
      ],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [1, 2],
      executorAgentId: 2,
      reviewerAgentId: 2,
    })
  })

  it('applies workflow and agent changes through one workflow_action event', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture workflow lead',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture workflow next',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo workflow-inline',
      repoType: 'git',
      gitUrl: 'git@example/workflow-inline.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Workflow handover' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        { action: 'assign_agent', agentId: 2 },
      ],
    })
    const before = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>

    const response = await rpc('comment/create', {
      taskId: task.id,
      content: '批准方案并交接执行者',
      workflowAction: 'approve-proposal',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })
    expect(response.response.status).toBe(200)
    expect(response.body).toMatchObject({
      content: '批准方案并交接执行者',
      workflowAction: 'approve-proposal',
      oldStage: 'discussing',
      newStage: 'developing',
      agentChanges: [
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: 1,
          toAgentId: 2,
        },
      ],
    })

    const after = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as Array<Record<string, unknown>>
    expect(after).toHaveLength(before.length + 1)
    expect(after.at(-1)).toMatchObject({
      type: 'workflow_action',
      workflowAction: 'approve-proposal',
      oldStage: 'discussing',
      newStage: 'developing',
      agentChanges: [
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: 1,
          toAgentId: 2,
        },
      ],
    })
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      workflowStage: 'developing',
      executorAgentId: 2,
      reviewerAgentId: 2,
      lastEventId: after.at(-1)?.id,
    })
  })

  it('rejects comment agentChanges on closed Tasks, invalid handovers, and non-privileged Agents', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const token = await enrollComputer(computer, 0x21)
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
      name: 'Fixture repo guard',

      repoType: 'git',
      gitUrl: 'git@example/guard.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Guard rails' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [
        { action: 'assign_agent', agentId: 2 },
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
      ],
    })
    const session = await target.one<{ id: number }>(
      `SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2 AND "desiredState"='active'`,
      [task.id, 2],
    )
    if (!session) throw new Error('expected an active session for agent 2')
    const agentRpc = (params: Record<string, unknown>) =>
      fetch(`${base}/api/comment/create`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Computer ${token}`,
          'x-beecodeai-caller-session-id': String(session.id),
        },
        body: JSON.stringify(params),
      })

    const eventCount = async () =>
      (
        (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body as unknown as {
          items: unknown[]
        }
      ).items.length

    // 非特权 Agent 发成员指令 → 拒绝且评论不写入
    const deniedCount = await eventCount()
    const denied = await agentRpc({
      taskId: task.id,
      content: 'agent managed changes',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')
    expect(await eventCount()).toBe(deniedCount)

    // 移除当前执行者且无交接 → ObjectInUse 且评论回滚不写入
    const beforeInUse = await eventCount()
    const inUse = await rpc('comment/create', {
      taskId: task.id,
      content: '这条评论不应出现',
      agentChanges: [{ action: 'remove_agent', agentId: 2 }],
    })
    expect(inUse.response.status).toBe(409)
    expect(inUse.body.code).toBe('ObjectInUse')
    expect(await eventCount()).toBe(beforeInUse)

    // 特权在岗 executor 可以随评论携带成员指令
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=$1', [task.id])
    const privilegedCount = await eventCount()
    const privileged = await agentRpc({
      taskId: task.id,
      content: '由我安排 [@lead](mention://agent/1) 之外的事',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(privileged.status).toBe(200)
    expect(await eventCount()).toBe(privilegedCount + 1)
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      agentIds: [2],
      pausedAgentIds: [1],
    })

    // agentChanges 不豁免 Agent 的 workflow 动作正文要求（Agent 空正文仍 InvalidParams）
    const workflowRequired = await agentRpc({
      taskId: task.id,
      content: '',
      workflowAction: 'rediscuss',
      agentChanges: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(workflowRequired.status).toBe(400)
    expect(((await workflowRequired.json()) as Record<string, unknown>).code).toBe('InvalidParams')

    // 已关闭任务拒绝成员指令
    await rpc('task/close', { id: task.id })
    const closedCount = await eventCount()
    const onClosed = await rpc('comment/create', {
      taskId: task.id,
      content: 'x',
      agentChanges: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect(onClosed.response.status).toBe(400)
    expect(onClosed.body.code).toBe('InvalidParams')
    expect(await eventCount()).toBe(closedCount)
  })

  it('makes a previously closed session permanently abandoned and publishes the change', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent',
      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo',
      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1',
      [task.id],
    )
    expect(session).toBeDefined()
    await rpc('session/close', { sessionId: session?.id })

    const published: Array<Record<string, unknown>> = []
    const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))
    const abandoned = await rpc('session/abandon', { sessionId: session?.id })
    unsubscribe()

    expect(abandoned.response.status).toBe(200)
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        session?.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'abandon' })
    expect(published).toEqual([
      { type: 'session.updated', sessionId: session?.id, taskId: task.id },
    ])
  })
})

describe('center secrets, workflow, context, and attachments', () => {
  it('keeps Credential detail out of lists and preserves full Provider list rows', async () => {
    const canary = 'SECRET_CANARY_452'
    const lines: string[] = []
    const original = console.log
    console.log = (line?: unknown) => lines.push(String(line))
    try {
      const credentialRepo = await rpc('repo/create', {
        name: 'Credential canary repo',
        repoType: 'git',
        gitUrl: 'git@example.com:credential-canary.git',
      })
      expect(
        (
          await rpc('credential/create', {
            name: 'Credential',
            repoId: credentialRepo.body.id,
            envText: `TOKEN=${canary}`,
            files: [{ name: 'secret.txt', content: canary, contentEncoding: 'utf8' }],
          })
        ).response.status,
      ).toBe(200)
      expect(JSON.stringify((await rpc('credential/get', { id: 1 })).body)).toContain(canary)
      expect(JSON.stringify((await rpc('credential/list')).body)).not.toContain(canary)
      expect(
        (
          await rpc('modelProvider/create', {
            name: 'Fixture provider provider',
            apiKey: canary,
            openaiUrl: 'https://provider.example.test/v1',
            isSupportResponsesApi: true,
            models: [{ id: 'model-a[1m]' }],
          })
        ).response.status,
      ).toBe(200)
      expect((await rpc('modelProvider/list')).body).toMatchObject({
        items: [
          {
            id: 1,
            modelApis: ['openai.chat', 'openai.responses'],
            models: [{ id: 'model-a[1m]' }],
            order: null,
          },
        ],
      })
      expect(JSON.stringify((await rpc('modelProvider/list')).body)).not.toContain(canary)
    } finally {
      console.log = original
    }
    expect(lines.join('\n')).not.toContain(canary)
    expect(lines.join('\n')).toContain('credential/create')
  })

  it('uses the authoritative Agent author for comments and mention-derived membership', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const token = await enrollComputer(computer, 0x22)
    await rpc('agent/create', {
      name: 'Fixture agent agent',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('agent/create', {
      name: 'Fixture agent mentioned',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    const assigned = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(assigned.response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
      executorAgentId: 1,
      reviewerAgentId: 1,
    })
    const plannedSession = (await target.one<{ id: number }>(
      `SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2 AND "desiredState"='active'`,
      [task.id, 1],
    )) as { id: number }
    const response = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${token}`,
        'x-beecodeai-caller-session-id': String(plannedSession.id),
      },
      body: JSON.stringify({
        taskId: task.id,
        content: 'agent comment [@mentioned](mention://agent/2)',
        attachmentRefs: [],
      }),
    })
    expect(response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(events.at(-1)).toMatchObject({
      type: 'comment',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: task.id,
      agentChanges: expect.arrayContaining([{ action: 'assign_agent', agentId: 2 }]),
    })
    const mismatched = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${token}`,
        'x-beecodeai-caller-session-id': String(plannedSession.id),
      },
      body: JSON.stringify({
        taskId: task.id,
        content: 'accepted',
        attachmentRefs: [],
        authorType: 'human',
        authorId: 'spoofed',
        authorTaskId: task.id + 998,
      }),
    })
    expect(mismatched.status).toBe(200)
    const updatedEvents = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(updatedEvents.at(-1)).toMatchObject({
      authorType: 'agent',
      authorId: 1,
      authorTaskId: task.id,
      content: 'accepted',
    })
  })

  it('uploads image and file before Task creation, binds both, and downloads exact bytes', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const sources = [
      {
        bytes: new Uint8Array([137, 80, 78, 71, 0, 255]),
        filename: '设计稿.png',
        declaredMediaType: 'text/plain',
        expectedMediaType: 'image/png',
      },
      {
        bytes: new Uint8Array([0, 255, 1, 2, 3]),
        filename: '说明.txt',
        declaredMediaType: 'application/octet-stream',
        expectedMediaType: 'text/plain; charset=utf-8',
      },
      {
        bytes: new TextEncoder().encode('name\tvalue\nfoo\t1\n'),
        filename: '数据.tsv',
        declaredMediaType: 'application/octet-stream',
        expectedMediaType: 'text/tab-separated-values; charset=utf-8',
      },
      {
        bytes: new TextEncoder().encode('unknown extension text\n'),
        filename: '无扩展名',
        declaredMediaType: 'application/octet-stream',
        expectedMediaType: 'text/plain',
      },
    ]
    const attachments: Array<Record<string, unknown>> = []
    for (const source of sources) {
      const form = new FormData()
      form.set(
        'file',
        new File([source.bytes], source.filename, { type: source.declaredMediaType }),
      )
      const uploaded = await uploadAttachment(form)
      expect(uploaded.status).toBe(200)
      attachments.push((await uploaded.json()) as Record<string, unknown>)
    }
    expect(attachments).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        attachmentRef: expect.stringMatching(/^mention:\/\/attachment\/\d{8}\/[0-9a-f-]{36}\.png$/),
        filename: '设计稿.png',
        mediaType: 'image/png',
        sizeBytes: sources[0]?.bytes.length,
      },
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        attachmentRef: expect.stringMatching(/^mention:\/\/attachment\/\d{8}\/[0-9a-f-]{36}\.txt$/),
        filename: '说明.txt',
        mediaType: 'text/plain; charset=utf-8',
        sizeBytes: sources[1]?.bytes.length,
      },
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        attachmentRef: expect.stringMatching(/^mention:\/\/attachment\/\d{8}\/[0-9a-f-]{36}\.tsv$/),
        filename: '数据.tsv',
        mediaType: 'text/tab-separated-values; charset=utf-8',
        sizeBytes: sources[2]?.bytes.length,
      },
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        attachmentRef: expect.stringMatching(/^mention:\/\/attachment\/\d{8}\/[0-9a-f-]{36}\.bin$/),
        filename: '无扩展名',
        mediaType: 'text/plain',
        sizeBytes: sources[3]?.bytes.length,
      },
    ])
    for (const attachment of attachments) {
      expect(
        await target.one('SELECT "taskId" FROM "attachments" WHERE "id"=$1', [attachment.id]),
      ).toEqual({ taskId: null })
    }

    const description = attachments
      .map((attachment, index) => `[附件 ${index + 1}](${attachment.attachmentRef})`)
      .join('\n')
    const task = (await rpc('task/create', { repoId: 1, title: 'Task', description })).body
    expect((await rpc('task/get', { id: task.id })).body.description).toBe(description)
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index]
      const source = sources[index]
      expect(
        await target.one('SELECT "taskId" FROM "attachments" WHERE "id"=$1', [attachment?.id]),
      ).toEqual({ taskId: task.id })
      expect((await rpc('attachment/get', { id: attachment?.id })).body).toMatchObject({
        filename: source?.filename,
        mediaType: source?.expectedMediaType,
      })
      const path = String(attachment?.attachmentRef).slice('mention://attachment/'.length)
      const downloaded = await getAttachment(path)
      expect(downloaded.headers.get('content-disposition')).toBe(
        `inline; filename*=UTF-8''${encodeURIComponent(source!.filename)}`,
      )
      expect(downloaded.headers.get('access-control-expose-headers')).toBe(
        'Content-Length,Content-Disposition',
      )
      expect(downloaded.status).toBe(200)
      expect(downloaded.headers.get('content-type')).toBe(source?.expectedMediaType)
      expect(downloaded.headers.get('content-length')).toBe(String(source?.bytes.length))
      expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(source?.bytes)

      const namedDownload = await getAttachment(
        `${path}?name=${encodeURIComponent(`附件 ${index + 1}.${String(source?.filename).split('.').pop()}`)}&download=1`,
      )
      expect(namedDownload.headers.get('content-disposition')).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(`附件 ${index + 1}.${String(source?.filename).split('.').pop()}`)}`,
      )
      expect(new Uint8Array(await namedDownload.arrayBuffer())).toEqual(source?.bytes)
    }
  })

  it('sandboxes document attachments while keeping scripts available', async () => {
    const upload = async (filename: string, mediaType: string, body: Uint8Array) => {
      const form = new FormData()
      form.set('file', new File([body], filename, { type: mediaType }))
      const response = await uploadAttachment(form)
      expect(response.status).toBe(200)
      const attachment = (await response.json()) as { attachmentRef: string }
      const path = String(attachment.attachmentRef).slice('mention://attachment/'.length)
      return getAttachment(path)
    }

    const svg = await upload(
      'logo.svg',
      'image/svg+xml',
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    )
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
    expect(svg.headers.get('content-security-policy')).toBe(
      'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups',
    )
    expect(svg.headers.get('x-content-type-options')).toBe('nosniff')

    const html = await upload(
      'prototype.html',
      'text/html',
      new TextEncoder().encode('<!doctype html><script>document.title=1</script>'),
    )
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(html.headers.get('content-security-policy')).toBe(
      'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups',
    )

    const xhtml = await upload(
      'page.xhtml',
      'application/xhtml+xml',
      new TextEncoder().encode(
        '<html xmlns="http://www.w3.org/1999/xhtml"><script>document.title=1</script></html>',
      ),
    )
    expect(xhtml.headers.get('content-type')).toBe('application/xhtml+xml')
    expect(xhtml.headers.get('content-security-policy')).toBe(
      'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups',
    )

    const png = await upload('pic.png', 'image/png', new Uint8Array([137, 80, 78, 71]))
    expect(png.headers.get('content-security-policy')).toBeNull()
    expect(png.headers.get('x-content-type-options')).toBe('nosniff')
  })
  it('keeps a temporary credential inside one open Task and deletes its bytes before close succeeds', async () => {
    await rpc('repo/create', {
      name: 'Temporary credential repo',
      repoType: 'git',
      gitUrl: 'git@example/temporary-credential.git',
    })
    const owner = (await rpc('task/create', { repoId: 1, title: 'Owner' })).body as { id: number }
    const other = (await rpc('task/create', { repoId: 1, title: 'Other' })).body as { id: number }
    const form = new FormData()
    form.set('taskId', String(owner.id))
    form.set('isTemporaryCredential', 'true')
    form.set('file', new File([new Uint8Array([7, 8, 9])], 'account.env'))

    const response = await uploadAttachment(form)
    expect(response.status).toBe(200)
    const uploaded = (await response.json()) as {
      id: string
      attachmentRef: string
      isTemporaryCredential: boolean
      contentDeletedAt: number | null
    }
    expect(uploaded).toMatchObject({
      isTemporaryCredential: true,
      contentDeletedAt: null,
    })
    const storedPath = join(root, 'attachments', rawAttachmentRef(uploaded.attachmentRef))
    expect(existsSync(storedPath)).toBe(true)
    const initialRead = await getAttachment(rawAttachmentRef(uploaded.attachmentRef))
    expect(initialRead.headers.get('x-beecodeai-temporary-credential')).toBe('true')

    const wrongTask = await rpc('comment/create', {
      taskId: other.id,
      content: `[credential](${uploaded.attachmentRef})`,
    })
    expect(wrongTask.response.status).toBe(409)
    expect(wrongTask.body.code).toBe('AttachmentReferenceMismatch')

    const accepted = await rpc('comment/create', {
      taskId: owner.id,
      content: `[🎫 account.env](${uploaded.attachmentRef})`,
    })
    expect(accepted.response.status).toBe(200)

    const closed = await rpc('task/close', { id: owner.id })
    expect(closed.response.status).toBe(200)
    expect(closed.body.status).toBe('closed')
    expect(existsSync(storedPath)).toBe(false)
    const stored = await target.one<{ isTemporaryCredential: boolean; contentDeletedAt: string }>(
      'SELECT "isTemporaryCredential", "contentDeletedAt" FROM "attachments" WHERE "id"=$1',
      [uploaded.id],
    )
    expect(stored?.isTemporaryCredential).toBe(true)
    expect(Number(stored?.contentDeletedAt)).toBeGreaterThan(0)

    const metadata = await rpc('attachment/get', { id: uploaded.id })
    expect(metadata.body).toMatchObject({
      isTemporaryCredential: true,
      contentDeletedAt: expect.any(Number),
    })
    const read = await getAttachment(rawAttachmentRef(uploaded.attachmentRef))
    expect(await read.json()).toMatchObject({ code: 'AttachmentContentDeleted' })
  })

  it('requires an open Task when uploading a temporary credential', async () => {
    const missingTask = new FormData()
    missingTask.set('isTemporaryCredential', 'true')
    missingTask.set('file', new File(['secret'], 'secret.txt'))
    expect((await uploadAttachment(missingTask)).status).toBe(400)

    await rpc('repo/create', {
      name: 'Closed task repo',
      repoType: 'git',
      gitUrl: 'git@example/closed-temporary-credential.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Closed' })).body as { id: number }
    await rpc('task/close', { id: task.id })
    const closedTask = new FormData()
    closedTask.set('taskId', String(task.id))
    closedTask.set('isTemporaryCredential', 'true')
    closedTask.set('file', new File(['secret'], 'secret.txt'))
    const response = await uploadAttachment(closedTask)
    expect(response.status).toBe(409)
  })

  it('commits metadata for files deleted before a later temporary credential deletion fails', async () => {
    await rpc('repo/create', {
      name: 'Delete failure repo',
      repoType: 'git',
      gitUrl: 'git@example/delete-failure.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Delete failure' })).body as {
      id: number
    }
    const upload = async (name: string) => {
      const form = new FormData()
      form.set('taskId', String(task.id))
      form.set('isTemporaryCredential', 'true')
      form.set('file', new File(['secret'], name))
      return (await (await uploadAttachment(form)).json()) as {
        id: string
        attachmentRef: string
      }
    }
    const deleted = await upload('deleted-first.txt')
    const failed = await upload('fails-second.txt')
    const deletedPath = join(root, 'attachments', rawAttachmentRef(deleted.attachmentRef))
    const failedPath = join(root, 'attachments', rawAttachmentRef(failed.attachmentRef))
    const earlierPath = join(root, 'attachments', '19700101', deletedPath.split('/').at(-1)!)
    mkdirSync(dirname(earlierPath), { recursive: true })
    renameSync(deletedPath, earlierPath)
    await target.client.query('UPDATE "attachments" SET "createdAt"=1 WHERE "id"=$1', [deleted.id])
    chmodSync(dirname(failedPath), 0o500)

    let closeStatus = 0
    try {
      closeStatus = (await rpc('task/close', { id: task.id })).response.status
    } finally {
      chmodSync(dirname(failedPath), 0o700)
    }
    expect(closeStatus).toBe(500)
    expect((await rpc('task/get', { id: task.id })).body.status).toBe('open')
    expect(existsSync(earlierPath)).toBe(false)
    const rows = await target.client.query<{
      id: string
      contentDeletedAt: string | null
    }>('SELECT "id", "contentDeletedAt" FROM "attachments" WHERE "id" IN ($1, $2) ORDER BY "id"', [
      deleted.id,
      failed.id,
    ])
    expect(rows.rows.find((row) => row.id === deleted.id)?.contentDeletedAt).not.toBeNull()
    expect(rows.rows.find((row) => row.id === failed.id)?.contentDeletedAt).toBeNull()

    const retried = await rpc('task/close', { id: task.id })
    expect(retried.response.status).toBe(200)
    expect(retried.body.status).toBe('closed')
    expect(existsSync(failedPath)).toBe(false)
    expect(
      await target.client.query<{ contentDeletedAt: string | null }>(
        'SELECT "contentDeletedAt" FROM "attachments" WHERE "id" IN ($1, $2)',
        [deleted.id, failed.id],
      ),
    ).toMatchObject({
      rows: [{ contentDeletedAt: expect.any(String) }, { contentDeletedAt: expect.any(String) }],
    })
  })

  it('enforces temporary credential metadata invariants in PostgreSQL', async () => {
    const values = ['credential', 'secret.txt', 'txt', 6, Date.now()]
    await expect(
      target.client.query(
        'INSERT INTO "attachments" ("id", "filename", "extension", "sizeBytes", "createdAt", "isTemporaryCredential") VALUES ($1, $2, $3, $4, $5, true)',
        values,
      ),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      target.client.query(
        'INSERT INTO "attachments" ("id", "filename", "extension", "sizeBytes", "createdAt", "contentDeletedAt") VALUES ($1, $2, $3, $4, $5, $5)',
        values,
      ),
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('rejects Task creation when a referenced Attachment does not exist', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const missing = 'mention://attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt'
    const created = await rpc('task/create', {
      repoId: 1,
      title: 'Task',
      description: `[missing](${missing})`,
    })
    expect(created.response.status).toBe(404)
    expect(await target.one('SELECT count(*)::int AS n FROM "tasks"')).toEqual({
      n: 0,
    })
  })

  it('lets multiple Tasks reference the same Attachment with first-wins claim', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const form = new FormData()
    form.set(
      'file',
      new File([new Uint8Array([1, 2, 3])], 'shared.png', {
        type: 'image/png',
      }),
    )
    const uploaded = (await (await uploadAttachment(form)).json()) as {
      id: string
      attachmentRef: string
    }
    const description = `[shared](${uploaded.attachmentRef})`
    const first = await rpc('task/create', {
      repoId: 1,
      title: 'First',
      description,
    })
    expect(first.response.status).toBe(200)
    const second = await rpc('task/create', {
      repoId: 1,
      title: 'Second',
      description,
    })
    expect(second.response.status).toBe(200)
    expect(
      await target.one('SELECT "taskId" FROM "attachments" WHERE "id"=$1', [uploaded.id]),
    ).toEqual({ taskId: first.body.id })
  })

  it('lets a new Task reference an Attachment uploaded inside another Task', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const owner = (await rpc('task/create', { repoId: 1, title: 'Owner' })).body as { id: number }
    const form = new FormData()
    form.set('file', new File([new Uint8Array([4, 5, 6])], 'owned.png', { type: 'image/png' }))
    form.set('taskId', String(owner.id))
    const uploaded = (await (await uploadAttachment(form)).json()) as {
      id: string
      attachmentRef: string
    }
    expect(uploaded.id).toBeTruthy()
    const created = await rpc('task/create', {
      repoId: 1,
      title: 'Referencing',
      description: `[image](${uploaded.attachmentRef})`,
    })
    expect(created.response.status).toBe(200)
    expect(
      await target.one('SELECT "taskId" FROM "attachments" WHERE "id"=$1', [uploaded.id]),
    ).toEqual({ taskId: owner.id })
  })

  it('deletes only temporary credential content and keeps the attachment row', async () => {
    await rpc('repo/create', {
      name: 'Temporary credential cleanup repo',
      repoType: 'git',
      gitUrl: 'git@example/temporary-cleanup.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Cleanup' })).body as {
      id: number
    }
    const upload = async (filename: string, temporary: boolean) => {
      const form = new FormData()
      if (temporary) {
        form.set('taskId', String(task.id))
        form.set('isTemporaryCredential', 'true')
      }
      form.set('file', new File([new Uint8Array([1, 2, 3])], filename))
      return (await (await uploadAttachment(form)).json()) as {
        id: string
        attachmentRef: string
      }
    }

    const temporary = await upload('secret.env', true)
    const temporaryPath = join(root, 'attachments', rawAttachmentRef(temporary.attachmentRef))
    expect(existsSync(temporaryPath)).toBe(true)
    expect((await rpc('attachment/deleteTemporaryContent', { id: temporary.id })).body).toEqual({
      deleted: true,
    })
    expect(existsSync(temporaryPath)).toBe(false)
    const stored = await target.one<{ contentDeletedAt: string | null }>(
      'SELECT "contentDeletedAt" FROM "attachments" WHERE "id"=$1',
      [temporary.id],
    )
    expect(Number(stored?.contentDeletedAt)).toBeGreaterThan(0)
    expect((await getAttachment(rawAttachmentRef(temporary.attachmentRef))).status).toBe(409)
    expect((await rpc('attachment/deleteTemporaryContent', { id: temporary.id })).body).toEqual({
      deleted: true,
    })

    const durable = await upload('durable.bin', false)
    const durablePath = join(root, 'attachments', rawAttachmentRef(durable.attachmentRef))
    const rejected = await rpc('attachment/deleteTemporaryContent', { id: durable.id })
    expect(rejected.response.status).toBe(400)
    expect(rejected.body.code).toBe('InvalidParams')
    expect(existsSync(durablePath)).toBe(true)
    expect(
      await target.one('SELECT "contentDeletedAt" FROM "attachments" WHERE "id"=$1', [durable.id]),
    ).toEqual({ contentDeletedAt: null })

    const unknown = await rpc('attachment/deleteTemporaryContent', {
      id: '0198a123-4567-7890-abcd-ef0123456789',
    })
    expect(unknown.response.status).toBe(404)
    expect(unknown.body.code).toBe('ObjectNotFound')
  })

  it('downloads an empty attachment from the direct path', async () => {
    const form = new FormData()
    form.set('file', new File([], 'empty.bin', { type: 'application/octet-stream' }))
    const attachment = (await (await uploadAttachment(form)).json()) as Record<string, unknown>
    const path = String(attachment.attachmentRef).slice('mention://attachment/'.length)
    const response = await getAttachment(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe('0')
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })

  it('reports a missing stored attachment file as not found', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'missing.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      attachmentRef: string
    }
    const path = rawAttachmentRef(attachment.attachmentRef)
    rmSync(join(root, 'attachments', path))

    const response = await getAttachment(path)

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      code: 'ObjectNotFound',
      message: 'Attachment not found',
    })
  })

  it('rejects a reference whose date or extension does not match metadata', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'canonical.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      attachmentRef: string
    }
    const path = rawAttachmentRef(attachment.attachmentRef)
    const slash = path.indexOf('/')
    const date = path.slice(0, slash)
    const file = path.slice(slash + 1)
    const id = file.slice(0, file.indexOf('.'))

    const wrongDate = await getAttachment(`20200101/${file}`)
    expect(wrongDate.status).toBe(404)
    expect(await wrongDate.json()).toMatchObject({
      code: 'ObjectNotFound',
      message: 'Attachment not found',
    })

    const wrongExtension = await getAttachment(`${date}/${id}.png`)
    expect(wrongExtension.status).toBe(404)

    const canonical = await getAttachment(path)
    expect(canonical.status).toBe(200)
    expect((await canonical.arrayBuffer()).byteLength).toBe(3)
  })

  it('reports an Attachment metadata probe over missing bytes as not found', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'probe.xyzzy'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      id: string
      attachmentRef: string
    }
    rmSync(join(root, 'attachments', rawAttachmentRef(attachment.attachmentRef)))

    const missing = await rpc('attachment/get', { id: attachment.id })
    expect(missing.response.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')
  })

  it('keeps known-extension Attachment metadata readable without reading missing bytes', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'known.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      id: string
      attachmentRef: string
      mediaType: string
    }
    rmSync(join(root, 'attachments', rawAttachmentRef(attachment.attachmentRef)))

    const metadata = await rpc('attachment/get', { id: attachment.id })
    expect(metadata.response.status).toBe(200)
    expect(metadata.body).toMatchObject({
      id: attachment.id,
      mediaType: 'application/octet-stream',
    })
  })

  it('reports a non-missing storage read error as an internal failure', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'broken.xyzzy'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      attachmentRef: string
    }
    const path = rawAttachmentRef(attachment.attachmentRef)
    const stored = join(root, 'attachments', path)
    rmSync(stored)
    mkdirSync(stored)

    const response = await getAttachment(path)

    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({
      code: 'InternalError',
      message: 'Internal error',
    })
  })

  it('rejects an oversized stored attachment before opening its file', async () => {
    const id = '0198a123-4567-7890-abcd-ef0123456789'
    await target.client.query(
      `INSERT INTO "attachments" ("id","taskId","filename","extension","sizeBytes","createdAt") VALUES ($1,NULL,'oversized.bin','bin',$2,$3)`,
      [id, 25 * 1024 * 1024 + 1, Date.UTC(2026, 7, 15)],
    )

    const response = await getAttachment(`20260815/${id}.bin`)

    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      code: 'PayloadTooLarge',
      message: '长期附件最大 25 MiB',
      data: { maxBytes: 25 * 1024 * 1024 },
    })
  })

  it('reports a stored attachment size mismatch before sending binary headers', async () => {
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'mismatch.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as {
      attachmentRef: string
    }
    const path = rawAttachmentRef(attachment.attachmentRef)
    writeFileSync(join(root, 'attachments', path), new Uint8Array([1, 2]))

    const response = await getAttachment(path)

    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({
      code: 'InternalError',
      message: 'Internal error',
    })
  })

  it('reuses an Attachment reference across Tasks without copying bytes or changing its source', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo source',

      repoType: 'git',
      gitUrl: 'git@example/source.git',
    })
    await rpc('repo/create', {
      name: 'Fixture repo target',

      repoType: 'git',
      gitUrl: 'git@example/target.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    const form = new FormData()
    form.set('taskId', String(task.id))
    form.set('file', new File([new Uint8Array([7, 8, 9])], 'a.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as Record<string, unknown>
    const content = `[file](${attachment.attachmentRef}) and \`${attachment.attachmentRef}\``
    await rpc('comment/create', {
      taskId: task.id,
      content,
      attachmentRefs: [rawAttachmentRef(attachment.attachmentRef)],
    })
    const before = await target.one('SELECT count(*)::int AS n FROM "attachments"')
    const targetTask = (await rpc('task/create', { repoId: 2, title: 'Target' })).body
    const reused = await rpc('comment/create', {
      taskId: targetTask.id,
      content,
      attachmentRefs: [rawAttachmentRef(attachment.attachmentRef)],
    })
    expect(reused.response.status).toBe(200)
    const comments = (await rpc('task/getEvents', { taskId: targetTask.id })).body.items as Array<{
      type: string
      content: string
    }>
    expect(comments.find((event) => event.type === 'comment')?.content).toBe(content)
    expect(await target.one('SELECT count(*)::int AS n FROM "attachments"')).toEqual(before)
    expect(
      await target.one('SELECT "taskId" FROM "attachments" WHERE "id"=$1', [attachment.id]),
    ).toEqual({
      taskId: task.id,
    })
  })

  it('accepts attachment comments without client-supplied attachmentRefs', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'a.bin'))
    const attachment = (await (await uploadAttachment(form)).json()) as Record<string, unknown>
    const content = `[file](${attachment.attachmentRef})`
    const result = await rpc('comment/create', {
      taskId: task.id,
      content,
    })
    expect(result.response.status).toBe(200)
    const comments = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<{
      type: string
      content: string
    }>
    expect(comments.find((event) => event.type === 'comment')?.content).toBe(content)
  })

  it('enforces Workflow roles without changing active Session desired state', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const token = await enrollComputer(computer, 0x23)
    await rpc('agent/create', {
      name: 'Fixture agent reviewer',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'Task' })).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 1 },
      ],
    })
    const plannedReviewerSession = (await target.one<{ id: number }>(
      `SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2 AND "desiredState"='active'`,
      [task.id, 1],
    )) as { id: number }
    const before = await target.one('SELECT "desiredState" FROM "sessions" WHERE "id"=$1', [
      plannedReviewerSession.id,
    ])
    const response = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${token}`,
        'x-beecodeai-caller-session-id': String(plannedReviewerSession.id),
      },
      body: JSON.stringify({
        taskId: task.id,
        content: 'proposal',
        attachmentRefs: [],
        workflowAction: 'propose',
      }),
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'InvalidWorkflowTransition',
    })
    expect((await rpc('task/get', { id: task.id })).body.workflowStage).toBe('discussing')

    const approved = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      attachmentRefs: [],
      workflowAction: 'approve-proposal',
    })
    expect(approved.response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body.workflowStage).toBe('developing')
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='acceptance' WHERE "id"=$1`, [
      task.id,
    ])
    const invalidRequestChanges = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${token}`,
        'x-beecodeai-caller-session-id': String(plannedReviewerSession.id),
      },
      body: JSON.stringify({
        taskId: task.id,
        content: 'blocking evidence',
        attachmentRefs: [],
        workflowAction: 'request-changes',
      }),
    })
    expect(invalidRequestChanges.status).toBe(409)
    expect(await invalidRequestChanges.json()).toMatchObject({
      code: 'InvalidWorkflowTransition',
      message:
        '当前 Workflow 阶段不能执行 request-changes: acceptance；Reviewer 发现 blocking 时应执行 reject',
    })
    expect((await rpc('task/get', { id: task.id })).body.workflowStage).toBe('acceptance')
    const reviewerReject = await fetch(`${base}/api/comment/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Computer ${token}`,
        'x-beecodeai-caller-session-id': String(plannedReviewerSession.id),
      },
      body: JSON.stringify({
        taskId: task.id,
        content: 'blocking evidence',
        attachmentRefs: [],
        workflowAction: 'reject',
      }),
    })
    expect(reviewerReject.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body.workflowStage).toBe('developing')
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='discussing' WHERE "id"=$1`, [
      task.id,
    ])
    expect(
      (
        await rpc('comment/create', {
          taskId: task.id,
          content: '',
          attachmentRefs: [],
          workflowAction: 'enter-privileged',
        })
      ).response.status,
    ).toBe(200)
    expect(await rpc('task/get', { id: task.id })).toMatchObject({
      body: { workflowStage: 'discussing', privilegedMode: true },
    })
    expect(
      (
        await rpc('comment/create', {
          taskId: task.id,
          content: '',
          attachmentRefs: [],
          workflowAction: 'exit-privileged',
        })
      ).response.status,
    ).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body.privilegedMode).toBe(false)
    await target.client.query(
      `UPDATE "tasks" SET "workflowStage"='acceptance',"privilegedMode"=true WHERE "id"=$1`,
      [task.id],
    )
    expect(
      (
        await rpc('comment/create', {
          taskId: task.id,
          content: '',
          attachmentRefs: [],
          workflowAction: 'accept',
        })
      ).response.status,
    ).toBe(200)
    expect(await rpc('task/get', { id: task.id })).toMatchObject({
      body: { workflowStage: 'done', privilegedMode: false },
    })
    expect(
      await target.one('SELECT "desiredState" FROM "sessions" WHERE "id"=$1', [
        plannedReviewerSession.id,
      ]),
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
      RuntimeInterruptFailed: 500,
    }
    for (const [code, status] of Object.entries(expected))
      expect(errors.errorCodeToHttpStatus(code as never)).toBe(status)
  })

  it('keeps device-only and legacy aliases unregistered', async () => {
    for (const method of ['daemon/session/ensure']) {
      const result = await rpc(method)
      expect(result.response.status, method).toBe(404)
      expect(result.body.code).toBe('MethodNotFound')
    }
  })

  it('rejects writes tied to a deleted Computer fixture', async () => {
    const computer = (await rpc('computer/create', { name: 'Deleted' })).body.computerId as number
    await target.client.query(
      'UPDATE "computers" SET "deletedAt"=$1,"updatedAt"=$1 WHERE "id"=$2',
      [Date.now(), computer],
    )
    expect(
      (
        await rpc('agent/create', {
          name: 'Fixture agent agent',

          computerId: computer,
          runtimeType: 'claude',
        })
      ).body.code,
    ).toBe('ComputerDeleted')
    expect(
      (
        await rpc('repo/create', {
          name: 'Fixture repo repo',

          repoType: 'local_path',
          computerId: computer,
          localPath: '/repo',
        })
      ).body.code,
    ).toBe('ComputerDeleted')
  })

  it('keeps closed Task history when deleting a Computer and cleans it on reopen', async () => {
    const computer = (await rpc('computer/create', { name: 'Historical computer' })).body
      .computerId as number
    const agent = (
      await rpc('agent/create', {
        name: 'Historical computer agent',
        computerId: computer,
        runtimeType: 'claude',
      })
    ).body
    const repo = (
      await rpc('repo/create', {
        name: 'Historical computer repo',
        repoType: 'git',
        gitUrl: 'git@example/historical-computer.git',
      })
    ).body
    const historicalTask = (
      await rpc('task/create', {
        repoId: repo.id,
        title: 'Historical computer Task',
      })
    ).body
    await rpc('comment/create', {
      taskId: historicalTask.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    const historicalSession = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2',
      [historicalTask.id, agent.id],
    )
    await rpc('task/close', { id: historicalTask.id, permanent: true })
    await target.client.query(
      'UPDATE "sessions" SET "desiredState"=\'active\',"desiredReason"=NULL,"desiredEndedAt"=NULL WHERE "id"=$1',
      [historicalSession.id],
    )

    const currentTask = (
      await rpc('task/create', {
        repoId: repo.id,
        title: 'Current computer Task',
      })
    ).body
    await rpc('comment/create', {
      taskId: currentTask.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    const currentSession = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=$2',
      [currentTask.id, agent.id],
    )

    expect((await rpc('computer/delete', { id: computer })).response.status).toBe(200)
    expect((await rpc('task/get', { id: currentTask.id })).body).toMatchObject({
      agentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
    expect((await rpc('task/get', { id: historicalTask.id })).body).toMatchObject({
      status: 'closed',
      agentIds: [agent.id],
      executorAgentId: agent.id,
      reviewerAgentId: agent.id,
    })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        currentSession.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'computer_deleted' })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        historicalSession.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'computer_deleted' })

    expect((await rpc('task/reopen', { id: historicalTask.id })).body).toMatchObject({
      status: 'open',
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
    expect(
      await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=$1', [
        historicalSession.id,
      ]),
    ).toEqual({ desiredState: 'ended', desiredReason: 'computer_deleted' })
  })

  it('filters an active Agent whose Computer was deleted before reopening a Task', async () => {
    const computer = (await rpc('computer/create', { name: 'Reopen deleted computer' })).body
      .computerId as number
    const agent = (
      await rpc('agent/create', {
        name: 'Reopen deleted computer agent',
        computerId: computer,
        runtimeType: 'claude',
      })
    ).body
    const repo = (
      await rpc('repo/create', {
        name: 'Reopen deleted computer repo',
        repoType: 'git',
        gitUrl: 'git@example/reopen-deleted-computer.git',
      })
    ).body
    const task = (
      await rpc('task/create', {
        repoId: repo.id,
        title: 'Reopen computer Task',
      })
    ).body
    await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    await rpc('task/close', { id: task.id, permanent: true })
    await target.client.query(
      'UPDATE "computers" SET "deletedAt"=$1,"updatedAt"=$1 WHERE "id"=$2',
      [Date.now(), computer],
    )

    expect((await rpc('task/reopen', { id: task.id })).body).toMatchObject({
      status: 'open',
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })
    expect(await target.one('SELECT "deletedAt" FROM "agents" WHERE "id"=$1', [agent.id])).toEqual({
      deletedAt: null,
    })
  })

  it('allocates globally unique numeric Task IDs under concurrent HTTP creates', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo repo',

      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        rpc('task/create', { repoId: 1, title: `T${index}` }),
      ),
    )
    expect(created.every(({ response }) => response.status === 200)).toBe(true)
    const ids = created.map(({ body }) => body.id as number)
    expect(ids.every(Number.isInteger)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    expect(created.every(({ body }) => !Object.hasOwn(body, 'num'))).toBe(true)
  })
})

describe('CRUD completeness and Task copy protection', () => {
  it('supports Provider soft delete and Credential, Memory, Collection CRUD', async () => {
    await rpc('modelProvider/create', {
      name: 'Fixture provider p',
      apiKey: 'x',
      anthropicUrl: 'https://provider.example.test',
      models: [{ id: 'model-a' }],
    })
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const agent = await rpc('agent/create', {
      name: 'Fixture agent a',

      computerId: computer,
      runtimeType: 'claude',
      providerId: 1,
      modelId: 'model-a',
      modelApi: 'anthropic.messages',
    })
    expect((await rpc('modelProvider/delete', { id: 1 })).body.deleted).toBe(true)
    expect(
      await target.one(
        'SELECT "apiKey","anthropicUrl","models","deletedAt" FROM "modelProviders" WHERE "id"=1',
      ),
    ).toEqual({
      apiKey: '',
      anthropicUrl: 'https://provider.example.test',
      models: [{ id: 'model-a' }],
      deletedAt: expect.any(String),
    })
    expect((await rpc('modelProvider/list')).body.items).toEqual([])
    expect((await rpc('modelProvider/get', { id: 1 })).body.code).toBe('ObjectNotFound')
    expect((await rpc('modelProvider/update', { id: 1, name: 'Nope' })).body.code).toBe(
      'ObjectNotFound',
    )
    expect((await rpc('modelProvider/delete', { id: 1 })).body.code).toBe('ObjectNotFound')
    expect((await rpc('agent/get', { id: agent.body.id })).body).toMatchObject({
      providerId: 1,
      modelId: 'model-a',
    })
    expect(
      (
        await rpc('agent/update', {
          id: agent.body.id,
          description: 'still editable',
        })
      ).body,
    ).toMatchObject({
      description: 'still editable',
      providerId: 1,
      modelId: 'model-a',
    })
    expect((await rpc('agent/update', { id: agent.body.id, modelId: 'model-a' })).body.code).toBe(
      'ObjectNotFound',
    )
    const copied = await rpc('agent/copy', {
      id: agent.body.id,
      name: 'Fixture agent copied-broken',
      computerId: computer,
    })
    expect(copied.response.status).toBe(200)
    expect(copied.body).toMatchObject({ providerId: 1, modelId: 'model-a' })
    expect(
      (
        await rpc('modelProvider/create', {
          name: 'Fixture provider p',
          apiKey: 'replacement',
          anthropicUrl: 'https://replacement.example.test',
          models: [{ id: 'replacement-model' }],
        })
      ).response.status,
    ).toBe(200)
    await rpc('repo/create', {
      name: 'Fixture repo r',
      repoType: 'git',
      gitUrl: 'git@example/r.git',
    })
    await rpc('credential/create', {
      name: 'Fixture credential c',
      description: 'kept description',
      instructions: 'kept instructions',
      envText: 'A=B',
      files: [{ name: 'token.txt', content: 'secret', contentEncoding: 'utf8' }],
      repoId: 1,
      autoMaterialize: true,
    })
    expect((await rpc('repo/get', { id: 1 })).body.credentialIds).toEqual([1])
    const taskUsingCredential = (await rpc('task/create', { repoId: 1, title: 'Uses credential' }))
      .body
    await target.client.query('UPDATE "tasks" SET "credentialIds"=\'[1]\'::jsonb WHERE "id"=$1', [
      taskUsingCredential.id,
    ])
    expect((await rpc('credential/delete', { id: 1 })).body).toEqual({
      deleted: true,
    })
    expect((await rpc('credential/list')).body).toEqual({ items: [] })
    expect((await rpc('credential/get', { id: 1 })).body.code).toBe('ObjectNotFound')
    expect((await rpc('credential/update', { id: 1, description: 'nope' })).body.code).toBe(
      'ObjectNotFound',
    )
    expect(
      await target.one(
        'SELECT "name","description","instructions","envText","deletedAt" FROM "credentials" WHERE "id"=1',
      ),
    ).toEqual({
      name: 'Fixture credential c #1',
      description: 'kept description',
      instructions: 'kept instructions',
      envText: '',
      deletedAt: expect.any(String),
    })
    expect(
      await target.one(
        'SELECT "name","content","contentEncoding","sizeBytes"::int AS "sizeBytes" FROM "credentialFiles" WHERE "credentialId"=1',
      ),
    ).toEqual({
      name: 'token.txt',
      content: '',
      contentEncoding: 'utf8',
      sizeBytes: 0,
    })
    expect((await rpc('repo/get', { id: 1 })).body.credentialIds).toEqual([])
    expect(
      await target.one('SELECT "credentialIds" FROM "tasks" WHERE "id"=$1', [
        taskUsingCredential.id,
      ]),
    ).toEqual({ credentialIds: [1] })
    expect(
      (
        await rpc('repo/update', {
          id: 1,
          description: 'still editable',
        })
      ).response.status,
    ).toBe(200)
    await rpc('repo/create', {
      name: 'Deleted repo rejected',
      repoType: 'git',
      gitUrl: 'git@example/deleted-repo.git',
    })
    expect((await rpc('repo/delete', { id: 2 })).body).toEqual({ deleted: true })
    expect(
      (
        await rpc('credential/create', {
          name: 'Deleted repo rejected',
          repoId: 2,
        })
      ).body.code,
    ).toBe('ObjectNotFound')
    expect(
      (
        await rpc('credential/create', {
          name: 'Fixture credential c',
          repoId: 1,
          envText: 'NEW=VALUE',
        })
      ).response.status,
    ).toBe(200)
    const human = {
      memoryPoolId: agent.body.memoryPoolId as number,
      authorType: 'human' as const,
    }
    const added = (
      await rpc('memory/add', {
        scope: 'agent',
        ...human,
        name: '中心 API 维护 Memory',
        contents: ['remember'],
      })
    ).body
    const memoryId = (added.affectedMemoryIds as number[])[0]
    const edited = await rpc('memory/edit', {
      authorType: 'human',
      id: memoryId,
      ifVersion: 1,
      content: 'updated',
    })
    expect(edited.body).toEqual({ affectedMemoryIds: [memoryId] })
    expect((await rpc('memory/list', { ...human, scopes: ['agent'] })).body.items).toEqual([
      expect.objectContaining({ id: memoryId, content: 'updated' }),
    ])
    await rpc('memory/forget', { authorType: 'human', ids: [memoryId] })
    expect((await rpc('memory/list', { ...human, scopes: ['agent'] })).body.items).toEqual([])
    await rpc('memory/restore', { authorType: 'human', ids: [memoryId] })
    expect(
      ((await rpc('memory/list', { ...human, scopes: ['agent'] })).body.items as unknown[]).length,
    ).toBe(1)
    expect((await rpc('agent/delete', { id: agent.body.id })).response.status).toBe(200)
    const collection = (await rpc('collection/create', { name: 'View', repoIds: [1] })).body
    expect((await rpc('collection/get', { id: collection.id })).body.repoIds).toEqual([1])
    await rpc('collection/update', { id: collection.id, name: 'Renamed' })
    expect((await rpc('collection/delete', { id: collection.id })).body.deleted).toBe(true)
  })

  it('returns resetRequired without changing a Task that has a Session', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent a',

      computerId: computer,
      runtimeType: 'claude',
    })
    await rpc('repo/create', {
      name: 'Fixture repo r1',

      repoType: 'git',
      gitUrl: 'git@example/r1.git',
    })
    await rpc('repo/create', {
      name: 'Fixture repo r2',

      repoType: 'git',
      gitUrl: 'git@example/r2.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,$1,1,$2,'active',1,1)`,
      [task.id, computer],
    )
    const result = await rpc('task/changeRepo', { id: task.id, repoId: 2 })
    expect(result.response.status).toBe(200)
    expect(result.body).toMatchObject({
      resetRequired: true,
      task: { id: task.id, repoId: 1 },
    })
    expect(
      await target.one('SELECT count(*)::int AS count FROM "sessions" WHERE "taskId"=$1', [
        task.id,
      ]),
    ).toEqual({ count: 1 })
  })

  it('confirmed Repo change abandons Sessions and cleans every Task root', async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    const daemon = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        calls.push({ path: request.url ?? '', body })
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify(
            request.url?.endsWith('/session/stop') ? { status: 'stopped' } : { status: 'cleaned' },
          ),
        )
      })
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    try {
      const address = daemon.address()
      if (!address || typeof address === 'string') throw new Error('missing daemon address')
      const endpoint = `http://127.0.0.1:${address.port}`
      const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
      const token = computerToken(computer, 0x31)
      await target.client.query(
        'UPDATE "computers" SET "daemonEndpoint"=$1,"computerToken"=$2 WHERE "id"=$3',
        [endpoint, token, computer],
      )
      await rpc('agent/create', {
        name: 'Fixture agent a',

        computerId: computer,
        runtimeType: 'claude',
      })
      await rpc('repo/create', {
        name: 'Fixture repo r1',

        repoType: 'git',
        gitUrl: 'git@example/r1.git',
      })
      await rpc('repo/create', {
        name: 'Fixture repo r2',

        repoType: 'git',
        gitUrl: 'git@example/r2.git',
      })
      const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body
      await target.client.query(
        `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,$1,1,$2,'active',1,1)`,
        [task.id, computer],
      )
      await target.client.query(
        `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","desiredEndedAt","createdAt","updatedAt") VALUES (3,$1,1,$2,'ended','task_lifecycle',1,1,1)`,
        [task.id, computer],
      )

      const result = await rpc('task/changeRepo', {
        id: task.id,
        repoId: 2,
        confirmReset: true,
      })
      expect(result.response.status).toBe(200)
      expect(result.body).toMatchObject({
        resetRequired: false,
        task: { id: task.id, repoId: 2, agentIds: [] },
      })
      expect(calls).toEqual([{ path: '/api/daemon/task/cleanup', body: { taskId: task.id } }])
      expect(
        await target.query(
          'SELECT "id","desiredState","desiredReason","desiredEndedAt" FROM "sessions" WHERE "taskId"=$1 ORDER BY "id"',
          [task.id],
        ),
      ).toEqual([
        {
          id: 2,
          desiredState: 'ended',
          desiredReason: 'abandon',
          desiredEndedAt: expect.any(String),
        },
        {
          id: 3,
          desiredState: 'ended',
          desiredReason: 'abandon',
          desiredEndedAt: '1',
        },
      ])
    } finally {
      await new Promise<void>((resolve) => daemon.close(() => resolve()))
    }
  })

  it('keeps the old Repo when confirmed Task root cleanup fails', async () => {
    let expectedTaskId = 0
    const daemon = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        if (request.url?.endsWith('/task/cleanup')) {
          response.statusCode = 409
          response.end(
            JSON.stringify({
              code: 'SessionUnavailable',
              message: 'runtime still active',
              data: { taskId: expectedTaskId, reason: 'active_runtime' },
            }),
          )
        } else response.end(JSON.stringify({ status: 'stopped' }))
      })
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    try {
      const address = daemon.address()
      if (!address || typeof address === 'string') throw new Error('missing daemon address')
      const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
      await target.client.query(
        'UPDATE "computers" SET "daemonEndpoint"=$1,"computerToken"=$2 WHERE "id"=$3',
        [`http://127.0.0.1:${address.port}`, computerToken(computer, 0x32), computer],
      )
      await rpc('agent/create', {
        name: 'Fixture agent a',

        computerId: computer,
        runtimeType: 'claude',
      })
      await rpc('repo/create', {
        name: 'Fixture repo r1',

        repoType: 'git',
        gitUrl: 'git@example/r1.git',
      })
      await rpc('repo/create', {
        name: 'Fixture repo r2',

        repoType: 'git',
        gitUrl: 'git@example/r2.git',
      })
      const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body
      expectedTaskId = task.id
      await target.client.query(
        `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,$1,1,$2,'active',1,1)`,
        [task.id, computer],
      )
      await target.client.query(
        `UPDATE "tasks" SET "agentIds"='[1]'::jsonb,"executorAgentId"=1 WHERE "id"=$1`,
        [task.id],
      )

      const result = await rpc('task/changeRepo', {
        id: task.id,
        repoId: 2,
        confirmReset: true,
      })
      expect(result.response.status).toBe(409)
      expect(result.body).toEqual({
        code: 'SessionUnavailable',
        message: 'runtime still active',
        data: { taskId: task.id, reason: 'active_runtime' },
      })
      expect((await rpc('task/get', { id: task.id })).body).toMatchObject({
        repoId: 1,
        agentIds: [],
        executorAgentId: null,
      })
      expect(
        await target.one('SELECT "desiredState","desiredReason" FROM "sessions" WHERE "id"=2'),
      ).toEqual({
        desiredState: 'ended',
        desiredReason: 'abandon',
      })
    } finally {
      await new Promise<void>((resolve) => daemon.close(() => resolve()))
    }
  })

  it('changes a clean Task Repo directly and treats the same Repo as a safe no-op', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo r1',

      repoType: 'git',
      gitUrl: 'git@example/r1.git',
    })
    await rpc('repo/create', {
      name: 'Fixture repo r2',

      repoType: 'git',
      gitUrl: 'git@example/r2.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body
    const changed = await rpc('task/changeRepo', { id: task.id, repoId: 2 })
    expect(changed.body).toMatchObject({
      resetRequired: false,
      task: { id: task.id, repoId: 2 },
    })
    const same = await rpc('task/changeRepo', {
      id: task.id,
      repoId: 2,
      confirmReset: true,
    })
    expect(same.body).toMatchObject({
      resetRequired: false,
      task: { id: task.id, repoId: 2 },
    })
    expect((await rpc('task/copy', { id: task.id, targetRepoId: 1 })).response.status).toBe(404)
  })

  it('Repo change clears execution ownership while preserving recurring configuration and Workflow', async () => {
    await rpc('repo/create', {
      name: 'Fixture repo r1',

      repoType: 'git',
      gitUrl: 'git@example/r1.git',
    })
    await rpc('repo/create', {
      name: 'Fixture repo r2',

      repoType: 'git',
      gitUrl: 'git@example/r2.git',
    })
    const task = (await rpc('task/create', { repoId: 1, title: 'T' })).body
    await target.client.query(
      `UPDATE "tasks" SET "status"='closed',"closedAt"=1,"workflowStage"='acceptance',"agentIds"='[]'::jsonb,"pausedAgentIds"='[]'::jsonb,"executorAgentId"=NULL,"reviewerAgentId"=NULL,"privilegedMode"=true,"isRecurring"=true,"recurrenceRule"='FREQ=DAILY',"dtstart"=1,"lastTriggeredAt"=2,"recurringAgentIds"='[]'::jsonb,"nextRunAt"=3,"autoFollowUpEnabled"=true,"autoFollowUpLastActivityAt"=4 WHERE "id"=$1`,
      [task.id],
    )
    const result = await rpc('task/changeRepo', {
      id: task.id,
      repoId: 2,
      confirmReset: true,
    })
    expect(result.body).toMatchObject({
      resetRequired: false,
      task: {
        id: task.id,
        repoId: 2,
        status: 'closed',
        workflowStage: 'acceptance',
        agentIds: [],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
        privilegedMode: false,
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY',
        recurringAgentIds: [],
        autoFollowUpEnabled: false,
      },
    })
  })
})

it('validates recurring configuration and derives the durable next occurrence on create and update', async () => {
  const repoResult = await rpc('repo/create', {
    name: 'Recurring repo',
    repoType: 'git',
    gitUrl: 'https://github.com/acme/recurring.git',
  })
  expect(repoResult.response.status).toBe(200)
  const repo = repoResult.body.id as number
  const manual = await rpc('task/create', {
    repoId: repo,
    title: 'manual recurring',
    isRecurring: true,
    recurrenceRule: null,
    dtstart: null,
  })
  expect(manual.response.status).toBe(200)
  expect(manual.body.nextRunAt).toBeNull()
  expect(
    (
      await rpc('task/update', {
        id: manual.body.id,
        recurrenceRule: 'FREQ=DAILY',
      })
    ).body,
  ).toMatchObject({
    code: 'InvalidParams',
    message: 'Scheduled recurring Task requires recurrenceRule and dtstart',
  })
  expect(
    (
      await rpc('task/create', {
        repoId: repo,
        title: 'invalid',
        isRecurring: true,
        recurrenceRule: 'not-an-rrule',
        dtstart: Date.now() + 60_000,
      })
    ).body.code,
  ).toBe('InvalidParams')
  const first = Date.now() + 60_000
  const created = await rpc('task/create', {
    repoId: repo,
    title: 'recurring',
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY',
    dtstart: first,
  })
  expect(created.response.status).toBe(200)
  expect(created.body.nextRunAt).toBe(first)
  const second = first + 1_000
  const updated = await rpc('task/update', {
    id: created.body.id,
    recurrenceRule: 'FREQ=HOURLY',
    dtstart: second,
  })
  expect(updated.response.status).toBe(200)
  expect(updated.body.nextRunAt).toBe(second)

  await target.client.query(
    `UPDATE "tasks" SET "recurrenceRule"='FREQ=DAILY',"dtstart"=1,"recurringAgentIds"='[]'::jsonb WHERE "id"=$1`,
    [manual.body.id],
  )
  const titleOnly = await rpc('task/update', {
    id: manual.body.id,
    title: 'still editable',
  })
  expect(titleOnly.response.status).toBe(200)
  const ordinary = await rpc('task/update', {
    id: manual.body.id,
    isRecurring: false,
  })
  expect(ordinary.body).toMatchObject({
    isRecurring: false,
    recurrenceRule: null,
    dtstart: null,
    recurringAgentIds: [],
    nextRunAt: null,
  })
})

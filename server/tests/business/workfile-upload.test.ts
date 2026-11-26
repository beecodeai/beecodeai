import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { computerTokenHash } from '../../src/computer-token.js'
import { DaemonClientError } from '../../src/daemon-client.js'
import { registerDaemonContextRoutes } from '../../src/daemon-context-routes.js'
import {
  agents,
  computers,
  repos,
  sessions,
  taskEvents,
  tasks,
  workfiles,
} from '../../src/db/schema.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import {
  handleWorkfileUploadChunk,
  registerWorkfileUploadRoutes,
} from '../../src/workfile-upload-routes.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
registerWorkfileUploadRoutes((method, handler) => handlers.set(method, handler))
registerDaemonContextRoutes((method, handler) => handlers.set(method, handler))

let target: OpenTestDatabase
let taskId = 0
let sessionId = 0
let computerId = 0
let agentId = 0
let otherComputerId = 0
let transient = vi.fn()
let uploadChunk = vi.fn()

const humanPrincipal = {
  audience: 'human' as const,
  userId: 1,
  isSuperAdmin: false,
  isReadOnly: false,
}

function ctxFor(computer?: number): HandlerCtx {
  return {
    deps: {
      db: target.database,
      daemonClient: { transient, uploadChunk, stream: vi.fn() },
    } as unknown as HandlerCtx['deps'],
    requestId: 'workfile-upload-test',
    humanPrincipal,
    ...(computer === undefined
      ? {}
      : {
          computerPrincipal: {
            audience: 'computer' as const,
            computerId: computer,
            ownerIsReadOnly: false,
          },
        }),
  } as HandlerCtx
}

async function rpc(method: string, params: Record<string, unknown>, ctx = ctxFor()) {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  return handler(ctx, params)
}

async function insertWorkfile(values: {
  sourceTaskId?: number
  computerId?: number
  extension?: string
  canonicalPath?: string
  filename?: string
}) {
  const [row] = await target.database.orm
    .insert(workfiles)
    .values({
      computerId: values.computerId ?? computerId,
      sourceTaskId: values.sourceTaskId ?? taskId,
      sourceAgentId: agentId,
      canonicalPath: values.canonicalPath ?? '/data/tasks/1/files/a-k3f9a.gz',
      filename: values.filename ?? 'a.tar.gz',
      extension: values.extension ?? 'gz',
      createdAt: Date.now(),
    })
    .returning()
  if (!row) throw new Error('workfile insert failed')
  return row
}

beforeAll(async () => {
  target = await openTestDatabase('workfile_upload')
  const now = Date.now()
  await seedHumanSession(target.database, 'workfile-upload-owner')
  const [computer] = await target.database.orm
    .insert(computers)
    .values({
      ownerUserId: 1,
      name: 'Upload computer',
      tokenHash: computerTokenHash('1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [other] = await target.database.orm
    .insert(computers)
    .values({
      ownerUserId: 1,
      name: 'Other computer',
      tokenHash: computerTokenHash('2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [agent] = await target.database.orm
    .insert(agents)
    .values({
      computerId: computer!.id,
      name: 'Upload agent',
      runtimeType: 'claude',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [repo] = await target.database.orm
    .insert(repos)
    .values({
      ownerUserId: 1,
      name: 'Upload repo',
      repoType: 'git',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [task] = await target.database.orm
    .insert(tasks)
    .values({
      repoId: repo!.id,
      title: 'Upload task',
      status: 'open',
      executorAgentId: agent!.id,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [session] = await target.database.orm
    .insert(sessions)
    .values({
      taskId: task!.id,
      agentId: agent!.id,
      computerId: computer!.id,
      desiredState: 'active',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  taskId = Number(task!.id)
  sessionId = Number(session!.id)
  computerId = Number(computer!.id)
  otherComputerId = Number(other!.id)
  agentId = Number(agent!.id)
})

afterAll(async () => target.cleanup())

describe('workfile/upload/start', () => {
  it('creates the file through the executor computer and inserts the workfile row', async () => {
    transient = vi.fn(
      async (_computerId: number, _action: string, body: { candidateName: string }) => ({
        canonicalPath: `/data/tasks/${taskId}/files/${body.candidateName}`,
      }),
    )
    const result = (await rpc('workfile/upload/start', {
      taskId,
      filename: 'db-backup.tar.gz',
      totalBytes: 1024,
    })) as { workfileRef: string }
    expect(result.workfileRef).toMatch(new RegExp(`^mention://workfile/${computerId}/\\d+\\.gz$`))
    expect(transient).toHaveBeenCalledWith(
      computerId,
      'workfile/upload/start',
      expect.objectContaining({
        taskId,
        candidateName: expect.stringMatching(/^db-backup-[a-z0-9]{5}\.tar\.gz$/),
        totalBytes: 1024,
      }),
      expect.anything(),
      expect.anything(),
      undefined,
      30_000,
    )
    const [row] = await target.database.orm
      .select()
      .from(workfiles)
      .where(eq(workfiles.id, Number(result.workfileRef.split('/').at(-1)!.split('.')[0])))
    expect(row).toMatchObject({
      computerId,
      sourceTaskId: taskId,
      sourceAgentId: agentId,
      filename: 'db-backup.tar.gz',
      extension: 'gz',
    })
  })

  it('retries a name conflict with a new random segment', async () => {
    const names: string[] = []
    transient = vi.fn(
      async (_computerId: number, _action: string, body: { candidateName: string }) => {
        names.push(body.candidateName)
        if (names.length === 1)
          throw new DaemonClientError('DaemonRpcError', '文件名冲突', {
            status: 409,
            code: 'UploadNameConflict',
          })
        return { canonicalPath: `/data/tasks/${taskId}/files/${body.candidateName}` }
      },
    )
    await rpc('workfile/upload/start', { taskId, filename: 'retry.bin', totalBytes: 1 })
    expect(names).toHaveLength(2)
    expect(names[0]).not.toBe(names[1])
  })

  it('removes the created file when the executor changed during creation', async () => {
    const [replacement] = await target.database.orm
      .insert(agents)
      .values({
        computerId: otherComputerId,
        name: 'Replacement agent',
        runtimeType: 'claude',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .returning()
    const cancel = vi.fn(async () => ({ deleted: true as const }))
    transient = vi.fn(
      async (_computerId: number, action: string, body: { candidateName: string }) => {
        if (action === 'workfile/upload/cancel') return cancel()
        await target.database.orm
          .update(tasks)
          .set({ executorAgentId: replacement!.id })
          .where(eq(tasks.id, taskId))
        return { canonicalPath: `/data/tasks/${taskId}/files/${body.candidateName}` }
      },
    )
    await expect(
      rpc('workfile/upload/start', { taskId, filename: 'changed.bin', totalBytes: 1 }),
    ).rejects.toMatchObject({ code: 'WorkfileTargetMissing' })
    expect(transient).toHaveBeenCalledWith(
      computerId,
      'workfile/upload/cancel',
      expect.objectContaining({ taskId }),
      expect.anything(),
      expect.anything(),
    )
    // 恢复执行者，后续用例继续用原电脑
    await target.database.orm
      .update(tasks)
      .set({ executorAgentId: agentId })
      .where(eq(tasks.id, taskId))
  })

  it('rejects closed tasks and tasks without an executor', async () => {
    await target.database.orm.update(tasks).set({ status: 'closed' }).where(eq(tasks.id, taskId))
    await expect(
      rpc('workfile/upload/start', { taskId, filename: 'a.bin', totalBytes: 1 }),
    ).rejects.toMatchObject({ code: 'TaskClosed' })
    await target.database.orm.update(tasks).set({ status: 'open' }).where(eq(tasks.id, taskId))

    await target.database.orm
      .update(tasks)
      .set({ executorAgentId: null })
      .where(eq(tasks.id, taskId))
    await expect(
      rpc('workfile/upload/start', { taskId, filename: 'a.bin', totalBytes: 1 }),
    ).rejects.toMatchObject({ code: 'WorkfileTargetMissing' })
    await target.database.orm
      .update(tasks)
      .set({ executorAgentId: agentId })
      .where(eq(tasks.id, taskId))
  })
})

describe('workfile/upload/chunk', () => {
  it('forwards the row path and bytes to the fixed computer', async () => {
    const row = await insertWorkfile({ canonicalPath: '/data/tasks/1/files/chunk-k3f9a.bin' })
    uploadChunk = vi.fn(async () => ({ receivedBytes: 3 }))
    const result = await handleWorkfileUploadChunk(ctxFor(), {
      taskId,
      workfileRef: `mention://workfile/${computerId}/${row.id}.gz`,
      offset: 0,
      totalBytes: 100,
      body: new TextEncoder().encode('abc'),
    })
    expect(result).toEqual({ receivedBytes: 3 })
    expect(uploadChunk).toHaveBeenCalledWith(
      computerId,
      { taskId, canonicalPath: '/data/tasks/1/files/chunk-k3f9a.bin', offset: 0 },
      expect.any(Uint8Array),
      expect.any(String),
      undefined,
    )
  })

  it('passes UploadOffsetMismatch through with receivedBytes', async () => {
    const row = await insertWorkfile({ canonicalPath: '/data/tasks/1/files/chunk2-k3f9a.bin' })
    uploadChunk = vi.fn(async () => {
      throw new DaemonClientError('DaemonRpcError', '上传偏移与文件大小不一致', {
        status: 409,
        code: 'UploadOffsetMismatch',
        data: { receivedBytes: 3 },
      })
    })
    await expect(
      handleWorkfileUploadChunk(ctxFor(), {
        taskId,
        workfileRef: `mention://workfile/${computerId}/${row.id}.gz`,
        offset: 9,
        totalBytes: 100,
        body: new TextEncoder().encode('x'),
      }),
    ).rejects.toMatchObject({
      code: 'UploadOffsetMismatch',
      httpStatus: 409,
      data: { receivedBytes: 3 },
    })
  })

  it('refuses a ref that belongs to another task', async () => {
    const row = await insertWorkfile({ canonicalPath: '/data/tasks/1/files/foreign-k3f9a.bin' })
    await expect(
      handleWorkfileUploadChunk(ctxFor(), {
        taskId: taskId + 999,
        workfileRef: `mention://workfile/${computerId}/${row.id}.gz`,
        offset: 0,
        totalBytes: 1,
        body: new TextEncoder().encode('x'),
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })
})

describe('workfile/upload/cancel', () => {
  it('deletes the file through its own computer, then the row; idempotent afterwards', async () => {
    const row = await insertWorkfile({ canonicalPath: '/data/tasks/1/files/cancel-k3f9a.bin' })
    transient = vi.fn(async () => ({ deleted: true }))
    await rpc('workfile/upload/cancel', {
      taskId,
      workfileRef: `mention://workfile/${computerId}/${row.id}.gz`,
    })
    expect(transient).toHaveBeenCalledWith(
      computerId,
      'workfile/upload/cancel',
      { taskId, canonicalPath: '/data/tasks/1/files/cancel-k3f9a.bin' },
      expect.anything(),
      expect.anything(),
    )
    const remaining = await target.database.orm
      .select()
      .from(workfiles)
      .where(eq(workfiles.id, row.id))
    expect(remaining).toHaveLength(0)

    transient = vi.fn()
    await expect(
      rpc('workfile/upload/cancel', {
        taskId,
        workfileRef: `mention://workfile/${computerId}/${row.id}.gz`,
      }),
    ).resolves.toEqual({ cancelled: true })
    expect(transient).not.toHaveBeenCalled()
  })
})

describe('catch-up workfile 元数据', () => {
  it('只下发本任务、本机、未关闭的行', async () => {
    const mine = await insertWorkfile({
      canonicalPath: `/data/tasks/${taskId}/files/mine-k3f9a.gz`,
      computerId,
    })
    const otherComputer = await insertWorkfile({
      canonicalPath: '/data/other/files/other-k3f9a.gz',
      computerId: otherComputerId,
    })
    const [event] = await target.database.orm
      .insert(taskEvents)
      .values({
        taskId,
        type: 'comment',
        authorType: 'user',
        authorId: 1,
        createdAt: Date.now(),
        content: [
          `[mine](mention://workfile/${computerId}/${mine.id}.gz)`,
          `[other](mention://workfile/${otherComputerId}/${otherComputer.id}.gz)`,
        ].join('\n\n'),
      })
      .returning()
    await target.database.orm
      .update(tasks)
      .set({ lastEventId: event!.id })
      .where(eq(tasks.id, taskId))

    const page = (await rpc(
      'daemon/session/taskEventsCatchUp',
      { sessionId, afterEventId: 0, limit: 50 },
      ctxFor(computerId),
    )) as { workfiles: Array<{ ref: string; canonicalPath: string }> }
    expect(page.workfiles).toEqual([
      {
        ref: `mention://workfile/${computerId}/${mine.id}.gz`,
        canonicalPath: `/data/tasks/${taskId}/files/mine-k3f9a.gz`,
      },
    ])

    await target.database.orm.update(tasks).set({ status: 'closed' }).where(eq(tasks.id, taskId))
    const closed = (await rpc(
      'daemon/session/taskEventsCatchUp',
      { sessionId, afterEventId: 0, limit: 50 },
      ctxFor(computerId),
    )) as { workfiles: unknown[] }
    expect(closed.workfiles).toEqual([])
    await target.database.orm.update(tasks).set({ status: 'open' }).where(eq(tasks.id, taskId))
  })
})

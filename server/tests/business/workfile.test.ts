import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { DaemonClientError } from '../../src/daemon-client.js'
import {
  agents,
  authSessions,
  computers,
  repos,
  sessions,
  tasks,
  teamMembers,
  workfiles,
} from '../../src/db/schema.js'
import { assertFileRefReadable } from '../../src/file-access.js'
import { registerFileRoutes } from '../../src/file-routes.js'
import type { Router } from '../../src/router.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { readWorkfileBinary } from '../../src/workfile-binary.js'
import { registerWorkfileRoutes } from '../../src/workfile-routes.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const handlers = new Map<string, RpcHandler>()
registerWorkfileRoutes((method, handler) => handlers.set(method, handler))
registerFileRoutes((method, handler) => handlers.set(method, handler))
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

let target: OpenTestDatabase
let ctx: HandlerCtx
let daemonResponse = new Response()
const transient = vi.fn(async () => ({
  canonicalPath: '/work/task/report.md',
  filename: 'report.md',
}))
const stream = vi.fn(async () => daemonResponse)
const ownerActor = { userId: 1, isSuperAdmin: false }

async function rpc(method: string, params: Record<string, unknown>) {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

beforeAll(async () => {
  target = await openTestDatabase('workfile')
  const now = Date.now()
  // Computer owner / repo owner 需要真实 active 用户行（resolveRepoReadActor 现查 users）。
  await seedHumanSession(target.database, 'workfile-owner')
  const [computer] = await target.database.orm
    .insert(computers)
    .values({
      ownerUserId: 1,
      name: 'Workfile computer',
      tokenHash: computerTokenHash(computerToken),
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  await encryptSeededSecrets(target.database.orm)
  const [agent] = await target.database.orm
    .insert(agents)
    .values({
      computerId: computer!.id,
      name: 'Workfile agent',
      runtimeType: 'claude',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [repo] = await target.database.orm
    .insert(repos)
    .values({
      ownerUserId: 1,
      name: 'Workfile repo',
      repoType: 'git',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  const [task] = await target.database.orm
    .insert(tasks)
    .values({
      repoId: repo!.id,
      title: 'Workfile task',
      status: 'open',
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
  ctx = {
    deps: {
      db: target.database,
      secretBox: createSecretBox(),
      daemonClient: { transient, stream },
    } as unknown as HandlerCtx['deps'],
    requestId: 'workfile-test',
  }
  Object.assign(ctx, { sessionId: session!.id })
})

afterEach(() => {
  stream.mockReset()
  stream.mockImplementation(async () => daemonResponse)
})

afterAll(async () => target.cleanup())

describe('Workfile routes', () => {
  it('records source metadata while keeping the canonical path private', async () => {
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    const created = await rpc('workfile/create', {
      sessionId,
      candidatePath: '/work/task/report.md',
    })

    expect(created).toMatchObject({
      id: expect.any(Number),
      workfileRef: expect.stringMatching(/^mention:\/\/workfile\/\d+\/\d+\.md$/),
      filename: 'report.md',
      extension: 'md',
      mediaType: 'text/markdown; charset=utf-8',
    })
    expect(created).not.toHaveProperty('canonicalPath')
    const [stored] = await target.database.orm.select().from(workfiles)
    expect(stored).toMatchObject({
      sourceTaskId: (await target.database.orm.select().from(tasks))[0]!.id,
      sourceAgentId: (await target.database.orm.select().from(agents))[0]!.id,
      canonicalPath: '/work/task/report.md',
      filename: 'report.md',
      extension: 'md',
    })
  })

  it('derives mediaType from the filename with a single Daemon call', async () => {
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    const callsBefore = transient.mock.calls.length
    transient.mockResolvedValueOnce({ canonicalPath: '/work/task/shot.png', filename: 'shot.png' })
    const image = await rpc('workfile/create', {
      sessionId,
      candidatePath: '/work/task/shot.png',
    })
    expect(image).toMatchObject({ mediaType: 'image/png' })

    transient.mockResolvedValueOnce({
      canonicalPath: '/work/task/inventory_unknown',
      filename: 'inventory_unknown',
    })
    const unknown = await rpc('workfile/create', {
      sessionId,
      candidatePath: '/work/task/inventory_unknown',
    })
    expect(unknown).toMatchObject({ mediaType: 'application/octet-stream' })

    // transient API 只允许一次 direct Daemon 调用：create 不再读 workfile/read。
    expect(transient.mock.calls.length - callsBefore).toBe(2)
    expect(stream).not.toHaveBeenCalled()
  })

  it.each([
    ['PermissionDenied', 403],
    ['InvalidParams', 400],
    ['WorkfileUnavailable', 404],
  ] as const)('preserves public Daemon validation error %s', async (code, status) => {
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    transient.mockRejectedValueOnce(
      new DaemonClientError('DaemonRpcError', `${code} detail`, {
        status,
        code,
        data: { candidatePath: 'report.md' },
      }),
    )
    await expect(
      rpc('workfile/create', { sessionId, candidatePath: 'report.md' }),
    ).rejects.toMatchObject({
      code,
      message: `${code} detail`,
      data: { candidatePath: 'report.md' },
      httpStatus: status,
    })
  })

  it('preserves a public Daemon Workfile read error', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    stream.mockRejectedValueOnce(
      new DaemonClientError('DaemonRpcError', 'Workfile disappeared', {
        status: 404,
        code: 'WorkfileUnavailable',
        data: { fileId: row!.id },
      }),
    )
    await expect(
      readWorkfileBinary(ctx, `${row!.computerId}/${row!.id}.${row!.extension}`, ownerActor),
    ).rejects.toMatchObject({
      code: 'WorkfileUnavailable',
      message: 'Workfile disappeared',
      data: { fileId: row!.id },
      httpStatus: 404,
    })
  })

  it('relays the Daemon stream and rejects computer or extension mismatches', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    daemonResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('current'))
          controller.close()
        },
      }),
      { headers: { 'content-length': '7', 'content-type': 'text/markdown' } },
    )

    const result = await readWorkfileBinary(
      ctx,
      `${row!.computerId}/${row!.id}.${row!.extension}`,
      ownerActor,
      { signal: new AbortController().signal },
    )
    expect(await new Response(result.stream).text()).toBe('current')
    expect(result).toMatchObject({
      filename: 'report.md',
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 7,
    })
    expect(stream).toHaveBeenCalledWith(
      row!.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/report.md' },
      'workfile-test',
      expect.any(AbortSignal),
    )

    await expect(
      readWorkfileBinary(ctx, `999/${row!.id}.${row!.extension}`, ownerActor),
    ).rejects.toMatchObject({ code: 'WorkfileReferenceMismatch' })
    await expect(
      readWorkfileBinary(ctx, `${row!.computerId}/${row!.id}.txt`, ownerActor),
    ).rejects.toMatchObject({ code: 'WorkfileReferenceMismatch' })
  })

  it('derives MIME from the original filename and probe for extensionless Workfiles', async () => {
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    transient.mockResolvedValueOnce({
      canonicalPath: '/work/task/inventory_unknown',
      filename: 'inventory_unknown',
    })
    await rpc('workfile/create', {
      sessionId,
      candidatePath: '/work/task/inventory_unknown',
    })
    const [row] = (await target.database.orm.select().from(workfiles)).filter(
      (item) => item.filename === 'inventory_unknown',
    )

    // 未知扩展名 + 文本样本：text/plain，探测不吞交付字节
    const bytes = new TextEncoder().encode('name\tvalue\nfoo\t1\n')
    daemonResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
      { headers: { 'content-length': String(bytes.length) } },
    )
    const text = await readWorkfileBinary(
      ctx,
      `${row!.computerId}/${row!.id}.${row!.extension}`,
      ownerActor,
      { signal: new AbortController().signal },
    )
    expect(text.mediaType).toBe('text/plain')
    expect(new Uint8Array(await new Response(text.stream).arrayBuffer())).toEqual(bytes)

    // 样本含 null byte：application/octet-stream，交付流仍完整
    const withNull = new Uint8Array([0x48, 0x00, 0x69])
    daemonResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(withNull)
          controller.close()
        },
      }),
      { headers: { 'content-length': String(withNull.length) } },
    )
    const binary = await readWorkfileBinary(
      ctx,
      `${row!.computerId}/${row!.id}.${row!.extension}`,
      ownerActor,
      { signal: new AbortController().signal },
    )
    expect(binary.mediaType).toBe('application/octet-stream')
    expect(new Uint8Array(await new Response(binary.stream).arrayBuffer())).toEqual(withNull)

    // null 在 8000 bytes 探测窗口之外：仍判 text，且大正文逐字节完整
    const large = new Uint8Array(64 * 1024)
    large.fill(0x61)
    large[8000] = 0
    daemonResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(large.subarray(0, 4096))
          controller.enqueue(large.subarray(4096))
          controller.close()
        },
      }),
      { headers: { 'content-length': String(large.length) } },
    )
    const beyondWindow = await readWorkfileBinary(
      ctx,
      `${row!.computerId}/${row!.id}.${row!.extension}`,
      ownerActor,
      { signal: new AbortController().signal },
    )
    expect(beyondWindow.mediaType).toBe('text/plain')
    expect(beyondWindow.sizeBytes).toBe(large.length)
    const delivered = new Uint8Array(await new Response(beyondWindow.stream).arrayBuffer())
    expect(delivered).toEqual(large)
  })

  it('caps probe IO at 8000 bytes even when upstream chunks are larger', async () => {
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    transient.mockResolvedValueOnce({
      canonicalPath: '/work/task/big_single_chunk',
      filename: 'big_single_chunk',
    })
    await rpc('workfile/create', {
      sessionId,
      candidatePath: '/work/task/big_single_chunk',
    })
    const [row] = (await target.database.orm.select().from(workfiles)).filter(
      (item) => item.filename === 'big_single_chunk',
    )

    // 上游单 chunk 64 KiB：跨过 8000 窗口后必须停止读取，且交付流逐字节完整
    const large = new Uint8Array(64 * 1024)
    large.fill(0x61)
    large[9000] = 0
    let readCalls = 0
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(large)
          controller.close()
        },
      }),
      { headers: { 'content-length': String(large.length) } },
    )
    const body = upstream.body!
    const originalGetReader = body.getReader.bind(body)
    vi.spyOn(body, 'getReader').mockImplementation(() => {
      const reader = originalGetReader()
      const originalRead = reader.read.bind(reader)
      return Object.assign(Object.create(Object.getPrototypeOf(reader)), reader, {
        read: (...args: Parameters<typeof reader.read>) => {
          readCalls += 1
          return originalRead(...args)
        },
      })
    })
    daemonResponse = new Response(body, {
      headers: { 'content-length': String(large.length) },
    })

    const result = await readWorkfileBinary(
      ctx,
      `${row!.computerId}/${row!.id}.${row!.extension}`,
      ownerActor,
      { signal: new AbortController().signal },
    )
    // 样本内（前 8000 bytes）无 null → text/plain，尽管第 9001 字节存在 null
    expect(result.mediaType).toBe('text/plain')
    // 有界 I/O：单 64 KiB chunk 只需一次 read 即完成探测
    expect(readCalls).toBe(1)
    const delivered = new Uint8Array(await new Response(result.stream).arrayBuffer())
    expect(delivered).toEqual(large)
  })

  it('serves Workfiles with a safe live-download filename', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    daemonResponse = new Response('current', {
      headers: { 'content-length': '7', 'content-type': 'text/markdown' },
    })
    const app = buildApp({ deps: ctx.deps, router: {} as Router })

    const response = await app.request(
      `/api/workfile/${row!.computerId}/${row!.id}.${row!.extension}`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''report.md")
    expect(response.headers.get('accept-ranges')).toBeNull()
    expect(await response.text()).toBe('current')
  })

  it('uses the requested display name and download disposition before the Workfile fallback', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    daemonResponse = new Response('current', {
      headers: { 'content-length': '7', 'content-type': 'text/markdown' },
    })
    const app = buildApp({ deps: ctx.deps, router: {} as Router })

    const named = await app.request(
      `/api/workfile/${row!.computerId}/${row!.id}.${row!.extension}?name=${encodeURIComponent('实时报告.md')}`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )
    expect(named.headers.get('content-disposition')).toBe(
      "inline; filename*=UTF-8''%E5%AE%9E%E6%97%B6%E6%8A%A5%E5%91%8A.md",
    )

    const download = await app.request(
      `/api/workfile/${row!.computerId}/${row!.id}.${row!.extension}?name=${encodeURIComponent('实时报告.md')}&download=1`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )
    expect(download.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''%E5%AE%9E%E6%97%B6%E6%8A%A5%E5%91%8A.md",
    )

    const invalidName = await app.request(
      `/api/workfile/${row!.computerId}/${row!.id}.${row!.extension}?name=${encodeURIComponent('/\\\r\n')}`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )
    expect(invalidName.headers.get('content-disposition')).toBe(
      "inline; filename*=UTF-8''report.md",
    )
  })

  it('cancels an invalid Daemon response body before rejecting it', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    let cancelled = false
    daemonResponse = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true
        },
      }),
      { headers: { 'content-type': 'text/markdown' } },
    )

    await expect(
      readWorkfileBinary(ctx, `${row!.computerId}/${row!.id}.${row!.extension}`, ownerActor),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
    expect(cancelled).toBe(true)
  })

  it('gates Workfile reads by Computer owner or sourceTask repo', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    const ref = `${row!.computerId}/${row!.id}.${row!.extension}`
    const daemonBody = () => {
      daemonResponse = new Response('current', {
        headers: { 'content-length': '7', 'content-type': 'text/markdown' },
      })
    }
    // 归属链 ①：Computer owner
    daemonBody()
    expect((await readWorkfileBinary(ctx, ref, ownerActor)).sizeBytes).toBe(7)
    // 归属链 ②：sourceTask 所属团队成员（非 Computer owner）
    const [workfileRepo] = await target.database.orm.select().from(repos)
    await target.database.orm.insert(teamMembers).values({
      teamId: workfileRepo!.teamId,
      userId: 3,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    daemonBody()
    expect((await readWorkfileBinary(ctx, ref, { userId: 3, isSuperAdmin: false })).sizeBytes).toBe(
      7,
    )
    // 非成员非 owner：403
    await expect(
      readWorkfileBinary(ctx, ref, { userId: 2, isSuperAdmin: false }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    // 归属链 ③：超管
    daemonBody()
    expect((await readWorkfileBinary(ctx, ref, { userId: 2, isSuperAdmin: true })).sizeBytes).toBe(
      7,
    )
  })

  it('checks Workfile ownership before the reference mismatch', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    // 非成员遇到 computerId 不匹配：返回 403，不借 409 探知该 id 是否存在
    await expect(
      readWorkfileBinary(ctx, `999/${row!.id}.${row!.extension}`, {
        userId: 2,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    // owner 通过归属后，仍按原语义返回 409
    await expect(
      readWorkfileBinary(ctx, `999/${row!.id}.${row!.extension}`, ownerActor),
    ).rejects.toMatchObject({ code: 'WorkfileReferenceMismatch' })
  })

  it('rejects assertFileRefReadable for missing or metadata-mismatched Workfiles', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    await expect(
      assertFileRefReadable(
        target.database.orm,
        ownerActor,
        `mention://workfile/${row!.computerId}/${row!.id}.${row!.extension}`,
      ),
    ).resolves.toBeUndefined()
    await expect(
      assertFileRefReadable(
        target.database.orm,
        ownerActor,
        `mention://workfile/999/${row!.id}.${row!.extension}`,
      ),
    ).rejects.toMatchObject({ code: 'WorkfileReferenceMismatch' })
    await expect(
      assertFileRefReadable(
        target.database.orm,
        ownerActor,
        `mention://workfile/${row!.computerId}/999999.${row!.extension}`,
      ),
    ).rejects.toMatchObject({ code: 'ObjectNotFound' })
  })

  it('rejects every Workfile read entry when the source Task is closed, and restores on reopen', async () => {
    const [row] = await target.database.orm.select().from(workfiles)
    const ref = `${row!.computerId}/${row!.id}.${row!.extension}`
    const mention = `mention://workfile/${ref}`
    Object.assign(ctx, {
      computerPrincipal: {
        audience: 'computer' as const,
        computerId: row!.computerId,
        ownerIsReadOnly: false,
      },
    })
    // 入口级：签名地址走文件 RPC（human principal），关闭前先签发，关闭后同一地址必须失效
    const [authSession] = await target.database.orm
      .select({ id: authSessions.id })
      .from(authSessions)
      .limit(1)
    Object.assign(ctx, {
      humanPrincipal: {
        audience: 'human' as const,
        userId: 1,
        isSuperAdmin: false,
        isReadOnly: false,
        authSessionId: authSession!.id,
      },
      humanFileSigner: { id: authSession!.id },
    })
    const { accessPath } = (await rpc('file/createAccessUrl', { ref: mention })) as {
      accessPath: string
    }
    await target.database.orm
      .update(tasks)
      .set({ status: 'closed' })
      .where(eq(tasks.id, row!.sourceTaskId))
    try {
      const daemonCallsBefore = stream.mock.calls.length
      // 三个读入口同一判定：关闭即不可读，且不向 daemon 发请求（不退化成离线/文件不可用）
      for (const read of [
        () => readWorkfileBinary(ctx, ref, ownerActor),
        () => rpc('file/getMetadata', { ref: mention }),
        () => rpc('file/createAccessUrl', { ref: mention }),
        () => assertFileRefReadable(target.database.orm, ownerActor, mention),
      ]) {
        await expect(read()).rejects.toMatchObject({
          code: 'WorkfileUnavailable',
          message: '任务已关闭，工作区文件已失效',
        })
      }
      expect(stream.mock.calls.length).toBe(daemonCallsBefore)
      // 归属先于关闭态：非成员仍拿 403，不借错误差异探知他人 workfile
      await expect(
        readWorkfileBinary(ctx, ref, { userId: 2, isSuperAdmin: false }),
      ).rejects.toMatchObject({ code: 'PermissionDenied' })
      // 超管同样读不到关闭任务的文件；行不删、不标记（可用性只看来源任务状态）
      await expect(
        readWorkfileBinary(ctx, ref, { userId: 2, isSuperAdmin: true }),
      ).rejects.toMatchObject({ code: 'WorkfileUnavailable' })
      const stillStored = await target.database.orm
        .select({ id: workfiles.id })
        .from(workfiles)
        .where(eq(workfiles.id, row!.id))
      expect(stillStored).toHaveLength(1)
      // HTTP 正文入口同样 404，正文带稳定 code 与文案
      const app = buildApp({ deps: ctx.deps, router: {} as Router })
      const response = await app.request(`/api/workfile/${ref}`, {
        headers: { authorization: `Computer ${computerToken}` },
      })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        code: 'WorkfileUnavailable',
        message: '任务已关闭，工作区文件已失效',
      })
      // 关闭前签发的访问地址：关闭后 GET 同样 404 + 同一文案（存量签名链接也失效）
      const signedResponse = await app.request(accessPath)
      expect(signedResponse.status).toBe(404)
      expect(await signedResponse.json()).toMatchObject({
        code: 'WorkfileUnavailable',
        message: '任务已关闭，工作区文件已失效',
      })
    } finally {
      await target.database.orm
        .update(tasks)
        .set({ status: 'open' })
        .where(eq(tasks.id, row!.sourceTaskId))
    }
    // 重开且文件还在：同一引用恢复可读
    stream.mockResolvedValueOnce(
      new Response(new Uint8Array(7), {
        headers: { 'content-length': '7', 'accept-ranges': 'bytes' },
      }),
    )
    const restored = await readWorkfileBinary(ctx, ref, ownerActor)
    expect(restored.sizeBytes).toBe(7)
  })
})

describe('Workfile byte ranges', () => {
  async function reportRow() {
    const rows = await target.database.orm.select().from(workfiles)
    return rows.find((item) => item.filename === 'report.md')!
  }
  function probeWindow(total: number, sample: Uint8Array): Response {
    return new Response(sample, {
      status: 206,
      headers: {
        'content-length': String(sample.length),
        'content-range': `bytes 0-${sample.length - 1}/${total}`,
        'accept-ranges': 'bytes',
      },
    })
  }
  function windowResponse(total: number, start: number, end: number): Response {
    const body = new Uint8Array(end - start + 1)
    return new Response(body, {
      status: 206,
      headers: {
        'content-length': String(body.length),
        'content-range': `bytes ${start}-${end}/${total}`,
        'accept-ranges': 'bytes',
      },
    })
  }
  function fullResponse(total: number): Response {
    return new Response(new Uint8Array(total), {
      headers: { 'content-length': String(total), 'accept-ranges': 'bytes' },
    })
  }
  const oneByteProbe = () => probeWindow(1000, new Uint8Array([0x78]))

  it('reads a satisfiable Range through the daemon window and relays Content-Range', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    const signal = new AbortController().signal
    stream
      .mockResolvedValueOnce(oneByteProbe())
      .mockResolvedValueOnce(windowResponse(1000, 100, 199))

    const result = await readWorkfileBinary(ctx, ref, ownerActor, {
      rangeHeader: 'bytes=100-199',
      signal,
    })

    expect(result).toMatchObject({
      sizeBytes: 100,
      contentRange: 'bytes 100-199/1000',
      acceptRanges: true,
      mediaType: 'text/markdown; charset=utf-8',
    })
    expect(new Uint8Array(await new Response(result.stream).arrayBuffer())).toHaveLength(100)
    expect(stream).toHaveBeenNthCalledWith(
      1,
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/report.md', range: { start: 0, end: 0 } },
      'workfile-test',
      expect.any(AbortSignal),
    )
    expect(stream).toHaveBeenNthCalledWith(
      2,
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/report.md', range: { start: 100, end: 199 } },
      'workfile-test',
      expect.any(AbortSignal),
    )
  })

  it('treats an over-long suffix as the whole representation', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    stream.mockResolvedValueOnce(oneByteProbe()).mockResolvedValueOnce(windowResponse(1000, 0, 999))

    const result = await readWorkfileBinary(ctx, ref, ownerActor, {
      rangeHeader: 'bytes=-5000',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ sizeBytes: 1000, contentRange: 'bytes 0-999/1000' })
    expect(stream).toHaveBeenNthCalledWith(
      2,
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/report.md', range: { start: 0, end: 999 } },
      'workfile-test',
      expect.any(AbortSignal),
    )
  })

  it.each(['Bytes=0-1', 'bytes =0-1', 'bytes= 0-1', 'bytes=0 - 1'])(
    'accepts a case/OWS tolerant range %s',
    async (header) => {
      const row = await reportRow()
      const ref = `${row.computerId}/${row.id}.${row.extension}`
      stream.mockResolvedValueOnce(oneByteProbe()).mockResolvedValueOnce(windowResponse(1000, 0, 1))
      const result = await readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: header,
        signal: new AbortController().signal,
      })
      expect(result.contentRange).toBe('bytes 0-1/1000')
    },
  )

  it.each(['BYTES=-5000', 'bytes= -5000', 'bytes=- 5000'])(
    'accepts a case/OWS tolerant suffix %s as the whole representation',
    async (header) => {
      const row = await reportRow()
      const ref = `${row.computerId}/${row.id}.${row.extension}`
      stream
        .mockResolvedValueOnce(oneByteProbe())
        .mockResolvedValueOnce(windowResponse(1000, 0, 999))
      const result = await readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: header,
        signal: new AbortController().signal,
      })
      expect(result.contentRange).toBe('bytes 0-999/1000')
    },
  )

  it.each(['bytes=1000-', 'bytes=200-100', 'bytes=-0'])(
    'rejects unsatisfiable %s with 416 and does not open a window',
    async (header) => {
      const row = await reportRow()
      const ref = `${row.computerId}/${row.id}.${row.extension}`
      stream.mockResolvedValueOnce(oneByteProbe())
      const result = await readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: header,
        signal: new AbortController().signal,
      })
      expect(result.rangeNotSatisfiable).toEqual({ total: 1000 })
      expect(result.sizeBytes).toBe(0)
      expect(stream).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['bytes=abc', 'bytes=0-1,2-3', 'items=0-1', 'bytes='])(
    'ignores %s and serves the whole file',
    async (header) => {
      const row = await reportRow()
      const ref = `${row.computerId}/${row.id}.${row.extension}`
      stream.mockResolvedValueOnce(oneByteProbe()).mockResolvedValueOnce(fullResponse(1000))
      const result = await readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: header,
        signal: new AbortController().signal,
      })
      expect(result.contentRange).toBeUndefined()
      expect(result.rangeNotSatisfiable).toBeUndefined()
      expect(result.sizeBytes).toBe(1000)
      expect(stream).toHaveBeenNthCalledWith(
        2,
        row.computerId,
        'workfile/read',
        { canonicalPath: '/work/task/report.md' },
        'workfile-test',
        expect.any(AbortSignal),
      )
    },
  )

  it('maps a shrunken window to 416 with the current size', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    stream.mockResolvedValueOnce(oneByteProbe()).mockResolvedValueOnce(
      new Response(new Uint8Array(300), {
        headers: { 'content-length': '300', 'accept-ranges': 'bytes' },
      }),
    )
    const result = await readWorkfileBinary(ctx, ref, ownerActor, {
      rangeHeader: 'bytes=400-',
      signal: new AbortController().signal,
    })
    expect(result.rangeNotSatisfiable).toEqual({ total: 300 })
  })

  it('relays a clamped Content-Range without re-parsing it', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    stream.mockResolvedValueOnce(oneByteProbe()).mockResolvedValueOnce(
      new Response(new Uint8Array(50), {
        status: 206,
        headers: {
          'content-length': '50',
          'content-range': 'bytes 400-449/450',
          'accept-ranges': 'bytes',
        },
      }),
    )
    const result = await readWorkfileBinary(ctx, ref, ownerActor, {
      rangeHeader: 'bytes=400-',
      signal: new AbortController().signal,
    })
    expect(result).toMatchObject({ contentRange: 'bytes 400-449/450', sizeBytes: 50 })
  })

  it('cancels a probe body larger than the bounded window', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    let cancelled = false
    stream.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(16000))
          },
          cancel() {
            cancelled = true
          },
        }),
        {
          status: 206,
          headers: {
            'content-length': '16000',
            'content-range': 'bytes 0-15999/100000',
            'accept-ranges': 'bytes',
          },
        },
      ),
    )
    // sampleBytes 由扩展名决定：report.md 已知，故 16000 > 1 即被拒绝。
    await expect(
      readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: 'bytes=0-1',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
    expect(cancelled).toBe(true)
  })

  it('rejects a probe response whose Content-Length disagrees with Content-Range', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    stream.mockResolvedValueOnce(
      new Response(new Uint8Array(1), {
        status: 206,
        headers: {
          'content-length': '5',
          'content-range': 'bytes 0-0/1000',
          'accept-ranges': 'bytes',
        },
      }),
    )
    await expect(
      readWorkfileBinary(ctx, ref, ownerActor, {
        rangeHeader: 'bytes=0-1',
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'InvalidDaemonResponse' })
  })

  it('serves a 206 Range response at the HTTP route', async () => {
    const row = await reportRow()
    const app = buildApp({ deps: ctx.deps, router: {} as Router })
    stream
      .mockResolvedValueOnce(oneByteProbe())
      .mockResolvedValueOnce(windowResponse(1000, 100, 199))
    const response = await app.request(
      `/api/workfile/${row.computerId}/${row.id}.${row.extension}`,
      { headers: { authorization: `Computer ${computerToken}`, Range: 'bytes=100-199' } },
    )
    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe('bytes 100-199/1000')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(response.headers.get('content-length')).toBe('100')
    expect((await response.arrayBuffer()).byteLength).toBe(100)
  })

  it('serves 416 for an unsatisfiable Range at the HTTP route', async () => {
    const row = await reportRow()
    const app = buildApp({ deps: ctx.deps, router: {} as Router })
    stream.mockResolvedValueOnce(oneByteProbe())
    const response = await app.request(
      `/api/workfile/${row.computerId}/${row.id}.${row.extension}`,
      { headers: { authorization: `Computer ${computerToken}`, Range: 'bytes=1000-' } },
    )
    expect(response.status).toBe(416)
    expect(response.headers.get('content-range')).toBe('bytes */1000')
    expect(response.headers.get('content-length')).toBe('0')
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    expect(await response.text()).toBe('')
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('probes Workfile metadata via the head path without a body', async () => {
    const row = await reportRow()
    stream.mockResolvedValueOnce(oneByteProbe())
    const result = await readWorkfileBinary(
      ctx,
      `${row.computerId}/${row.id}.${row.extension}`,
      ownerActor,
      { head: true },
    )
    expect(result.sizeBytes).toBe(1000)
    expect(result.mediaType).toBe('text/markdown; charset=utf-8')
    expect(result.acceptRanges).toBe(true)
    expect(stream).toHaveBeenCalledTimes(1)
    expect(stream).toHaveBeenCalledWith(
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/report.md', range: { start: 0, end: 0 } },
      expect.any(String),
      undefined,
    )
  })

  it('serves Workfile metadata over file/getMetadata with the full field set', async () => {
    const row = await reportRow()
    Object.assign(ctx, {
      computerPrincipal: {
        audience: 'computer' as const,
        computerId: row.computerId,
        ownerIsReadOnly: false,
      },
    })
    stream.mockResolvedValueOnce(oneByteProbe())
    const result = await rpc('file/getMetadata', {
      ref: `mention://workfile/${row.computerId}/${row.id}.${row.extension}`,
    })
    expect(result).toEqual({
      mediaType: 'text/markdown; charset=utf-8',
      sizeBytes: 1000,
      filename: 'report.md',
    })
  })

  it('reports ComputerOffline over file/getMetadata when the Workfile computer is offline', async () => {
    const row = await reportRow()
    Object.assign(ctx, {
      computerPrincipal: {
        audience: 'computer' as const,
        computerId: row.computerId,
        ownerIsReadOnly: false,
      },
    })
    const [before] = await target.database.orm
      .select({ token: computers.tokenHash })
      .from(computers)
      .where(eq(computers.id, row.computerId))
    await target.database.orm
      .update(computers)
      .set({ tokenHash: null })
      .where(eq(computers.id, row.computerId))
    try {
      await expect(
        rpc('file/getMetadata', {
          ref: `mention://workfile/${row.computerId}/${row.id}.${row.extension}`,
        }),
      ).rejects.toMatchObject({ code: 'ComputerOffline' })
    } finally {
      await target.database.orm
        .update(computers)
        .set({ tokenHash: before?.token ?? null })
        .where(eq(computers.id, row.computerId))
    }
  })

  it('relays Accept-Ranges from a full read without a probe when no Range is sent', async () => {
    const row = await reportRow()
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    daemonResponse = fullResponse(7)
    const result = await readWorkfileBinary(ctx, ref, ownerActor)
    expect(result.acceptRanges).toBe(true)
    expect(stream).toHaveBeenCalledTimes(1)
  })
})
describe('Workfile text types', () => {
  async function createWorkfile(filename: string, canonicalPath: string) {
    transient.mockResolvedValueOnce({ canonicalPath, filename })
    const sessionId = (await target.database.orm.select().from(sessions))[0]!.id
    const created = await rpc('workfile/create', { sessionId, candidatePath: canonicalPath })
    const [row] = await target.database.orm
      .select()
      .from(workfiles)
      .where(eq(workfiles.id, Number(created.id)))
    return row!
  }

  it('serves .bat as text/plain with a one-byte probe', async () => {
    const row = await createWorkfile('run.bat', '/work/task/run.bat')
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    stream.mockResolvedValueOnce(
      new Response(new Uint8Array([0x65]), {
        status: 206,
        headers: {
          'content-length': '1',
          'content-range': 'bytes 0-0/12',
          'accept-ranges': 'bytes',
        },
      }),
    )
    const head = await readWorkfileBinary(ctx, ref, ownerActor, {
      head: true,
      signal: new AbortController().signal,
    })
    expect(head).toMatchObject({ mediaType: 'text/plain; charset=utf-8', sizeBytes: 12 })
    expect(stream).toHaveBeenNthCalledWith(
      1,
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/run.bat', range: { start: 0, end: 0 } },
      'workfile-test',
      expect.any(AbortSignal),
    )

    const body = new TextEncoder().encode('echo hello\n')
    stream.mockResolvedValueOnce(
      new Response(body, { headers: { 'content-length': String(body.length) } }),
    )
    const full = await readWorkfileBinary(ctx, ref, ownerActor, {
      signal: new AbortController().signal,
    })
    expect(full).toMatchObject({ mediaType: 'text/plain; charset=utf-8', sizeBytes: body.length })
    expect(new Uint8Array(await new Response(full.stream).arrayBuffer())).toEqual(body)
    expect(stream).toHaveBeenLastCalledWith(
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/run.bat' },
      'workfile-test',
      expect.any(AbortSignal),
    )
  })

  it('samples extensionless Dockerfile before serving text/plain', async () => {
    const row = await createWorkfile('Dockerfile', '/work/task/Dockerfile')
    expect(row.extension).toBe('bin')
    const ref = `${row.computerId}/${row.id}.${row.extension}`
    const sample = new TextEncoder().encode('FROM node:24\n')
    stream.mockResolvedValueOnce(
      new Response(sample, {
        status: 206,
        headers: {
          'content-length': String(sample.length),
          'content-range': `bytes 0-${sample.length - 1}/20`,
          'accept-ranges': 'bytes',
        },
      }),
    )
    const head = await readWorkfileBinary(ctx, ref, ownerActor, {
      head: true,
      signal: new AbortController().signal,
    })
    expect(head).toMatchObject({ mediaType: 'text/plain', sizeBytes: 20 })
    expect(stream).toHaveBeenNthCalledWith(
      1,
      row.computerId,
      'workfile/read',
      { canonicalPath: '/work/task/Dockerfile', range: { start: 0, end: 7999 } },
      'workfile-test',
      expect.any(AbortSignal),
    )

    const body = new TextEncoder().encode('FROM node:24\nRUN echo hi\n')
    stream.mockResolvedValueOnce(
      new Response(body, {
        headers: { 'content-length': String(body.length), 'accept-ranges': 'bytes' },
      }),
    )
    const full = await readWorkfileBinary(ctx, ref, ownerActor, {
      signal: new AbortController().signal,
    })
    expect(full).toMatchObject({ mediaType: 'text/plain', sizeBytes: body.length })
    expect(new Uint8Array(await new Response(full.stream).arrayBuffer())).toEqual(body)
  })
})

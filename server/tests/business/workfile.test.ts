import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { DaemonClientError } from '../../src/daemon-client.js'
import {
  agents,
  computers,
  repoMembers,
  repos,
  sessions,
  tasks,
  workfiles,
} from '../../src/db/schema.js'
import { assertFileRefReadable } from '../../src/file-access.js'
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
      daemonEndpoint: 'http://daemon.test',
      computerToken,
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
      repoType: 'test',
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
      new AbortController().signal,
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
      new AbortController().signal,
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
      new AbortController().signal,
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
      new AbortController().signal,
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
      new AbortController().signal,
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
    // 归属链 ②：sourceTask 所属库成员（非 Computer owner）
    await target.database.orm.insert(repoMembers).values({
      repoId: (await target.database.orm.select().from(repos))[0]!.id,
      userId: 3,
      role: 'member',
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
})

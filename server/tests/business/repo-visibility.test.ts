import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import {
  agents,
  computers,
  repos,
  sessions,
  taskEvents,
  tasks,
  workfiles,
} from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import type { SearchSystem } from '../../src/search/search-service.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root = ''
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let relay: ReturnType<typeof attachStreamWebSocket>
let base = ''
let A = { id: 0, token: '' }
let B = { id: 0, token: '' }
let C = { id: 0, token: '' }
let S = { id: 0, token: '' }
let privateAttachment = { id: '', attachmentRef: '' }
let credentialId = 0
let searched: Parameters<SearchSystem['search']>[0] | undefined

const search: SearchSystem = {
  configured: true,
  start: async () => undefined,
  stop: async () => undefined,
  async search(input) {
    searched = input
    return { estimatedTotalHits: 0, hits: [] }
  },
  async status(): Promise<never> {
    throw new Error('search/status not used')
  },
  async requestRebuild(): Promise<never> {
    throw new Error('search/rebuild not used')
  },
  health() {
    return { state: 'normal', pendingDocuments: 0, oldestPendingAt: null }
  },
}

async function seedUser(label: string, isSuperAdmin = false) {
  const token = await seedHumanSession(db, label, { isSuperAdmin })
  const row = await target.one<{ id: number }>('SELECT max(id)::int AS id FROM users')
  if (!row) throw new Error('seed user failed')
  return { id: row.id, token }
}

async function rpc(method: string, params: unknown = {}, token?: string) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? humanHeaders(token) : {}) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function upload(token: string, filename: string, taskId?: number) {
  const form = new FormData()
  form.set('file', new Blob([filename + '-bytes']), filename)
  if (taskId !== undefined) form.set('taskId', String(taskId))
  const response = await fetch(base + '/api/attachment/upload', {
    method: 'POST',
    headers: humanHeaders(token),
    body: form,
  })
  return (await response.json()) as { id: string; attachmentRef: string }
}

function connect(token: string) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/ws/stream', [
      'beecodeai.session',
      'beecodeai.token.' + token,
    ])
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function nextJson(ws: WebSocket) {
  return new Promise<Record<string, unknown>>((resolve) => {
    ws.once('message', (raw) => resolve(JSON.parse(raw.toString()) as Record<string, unknown>))
  })
}

function collectFrames(
  ws: WebSocket,
  predicate: (frame: Record<string, unknown>) => boolean,
  timeoutMs = 3_000,
) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage)
      reject(new Error('frame timeout'))
    }, timeoutMs)
    const onMessage = (raw: { toString: () => string }) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>
      if (!predicate(frame)) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(frame)
    }
    ws.on('message', onMessage)
  })
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-visibility-'))
  target = await openTestDatabase('repo_visibility')
  db = target.database
  A = await seedUser('owner-a')
  B = await seedUser('member-b')
  C = await seedUser('stranger-c')
  S = await seedUser('superadmin-s', true)
  await db.orm.insert(repos).values([
    {
      id: 1,
      ownerUserId: A.id,
      name: 'Private repo',
      repoType: 'git',
      gitUrl: 'git@example/private.git',
      visibility: 'private',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      name: 'Internal repo',
      repoType: 'git',
      gitUrl: 'git@example/internal.git',
      visibility: 'internal',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(tasks).values([
    { id: 1, repoId: 1, title: 'Private task', status: 'open', createdAt: 1, updatedAt: 1 },
    {
      id: 2,
      repoId: 2,
      title: 'Internal child task',
      status: 'open',
      parentTaskId: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(computers).values({
    id: 1,
    ownerUserId: A.id,
    name: 'PC',
    computerToken: '1.' + 'A'.repeat(43),
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(agents).values({
    id: 1,
    computerId: 1,
    name: 'Agent',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(sessions).values([
    {
      id: 1,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'active',
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      taskId: 2,
      agentId: 1,
      computerId: 1,
      desiredState: 'active',
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await db.orm.insert(workfiles).values({
    id: 1,
    computerId: 1,
    sourceTaskId: 1,
    sourceAgentId: 1,
    canonicalPath: '/x/report.md',
    filename: 'report.md',
    extension: 'md',
    createdAt: 1,
  })
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
    search,
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  relay = attachStreamWebSocket(server, deps)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
  await rpc('repo/addMember', { repoId: 1, userId: B.id }, A.token)
  const cred = await rpc(
    'credential/create',
    { name: 'Private credential', repoId: 1, envText: 'K=V' },
    A.token,
  )
  credentialId = Number(cred.body.id)
  privateAttachment = await upload(A.token, 'private.txt', 1)
  clearRepoVisibilityCache()
})

afterEach(async () => {
  await relay.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('repo read visibility (S2a)', () => {
  it('默认 internal：非成员可读，列表包含', async () => {
    expect((await rpc('task/get', { id: 2 }, C.token)).response.status).toBe(200)
    const repos = await rpc('repo/list', {}, C.token)
    expect((repos.body.items as Array<{ id: number }>).map((r) => r.id)).toContain(2)
    const tasks = await rpc('task/list', {}, C.token)
    expect((tasks.body.items as Array<{ id: number }>).map((t) => t.id)).toContain(2)
  })

  it('private 库按 id 越权 ⇒ 403（逐类入口，文案不含库名）', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['repo/get', { id: 1 }],
      ['task/get', { id: 1 }],
      ['task/getEvents', { taskId: 1 }],
      ['session/get', { sessionId: 1 }],
      ['session/status', { sessionId: 1 }],
      ['session/messages', { sessionId: 1 }],
      ['session/gitStatus', { sessionId: 1 }],
      ['session/contextUsage', { sessionId: 1 }],
      ['session/runtimeInfo', { sessionId: 1 }],
      ['session/interrupt', { sessionId: 1 }],
      ['attachment/get', { id: privateAttachment.id }],
      ['credential/get', { id: credentialId }],
      ['file/createAccessUrl', { ref: privateAttachment.attachmentRef }],
      ['file/createAccessUrl', { ref: 'mention://workfile/1/1.md' }],
      ['pullRequest/view', { taskId: 1, url: 'https://github.com/acme/repo/pull/1' }],
      ['pullRequest/listComputers', { taskId: 1 }],
      ['modelPerformance/summary', { computerId: 1, since: 0, until: 1, taskId: 1 }],
      ['modelPerformance/list', { computerId: 1, since: 0, until: 1, taskId: 1 }],
    ]
    for (const [method, params] of cases) {
      const result = await rpc(method, params, C.token)
      expect(result.response.status, method).toBe(403)
      expect(result.body.code, method).toBe('PermissionDenied')
      expect(String(result.body.message), method).not.toContain('Private repo')
    }
  })

  it('owner 与成员可见；private→internal 反向放行', async () => {
    expect((await rpc('task/get', { id: 1 }, A.token)).response.status).toBe(200)
    expect((await rpc('task/get', { id: 1 }, B.token)).response.status).toBe(200)
    await target.client.query("UPDATE repos SET visibility='internal' WHERE id=1")
    clearRepoVisibilityCache()
    expect((await rpc('task/get', { id: 1 }, C.token)).response.status).toBe(200)
  })

  it('列表与搜索查询期过滤、可见集下推', async () => {
    const repoNames = (
      (await rpc('repo/list', {}, C.token)).body.items as Array<{ name: string }>
    ).map((r) => r.name)
    expect(repoNames).toContain('Internal repo')
    expect(repoNames).not.toContain('Private repo')
    expect((await rpc('task/list', {}, C.token)).body.items).toEqual([
      expect.objectContaining({ id: 2 }),
    ])
    expect((await rpc('session/list', {}, C.token)).body.items).toEqual([
      expect.objectContaining({ id: 2 }),
    ])
    expect((await rpc('credential/list', {}, C.token)).body.items).toEqual([])

    const col = await rpc('collection/create', { name: 'Both', repoIds: [1, 2] }, A.token)
    const colItem = (
      (await rpc('collection/list', {}, C.token)).body.items as Array<{
        id: number
        repoIds: number[]
      }>
    ).find((row) => row.id === col.body.id)
    expect(colItem?.repoIds).toEqual([2])
    expect((await rpc('collection/get', { id: col.body.id }, C.token)).body.repoIds).toEqual([2])

    searched = undefined
    expect((await rpc('task/search', { query: 'x', repoIds: [1] }, C.token)).response.status).toBe(
      403,
    )
    searched = undefined
    expect(
      (await rpc('task/search', { query: 'x', repoIds: [1, 2] }, C.token)).response.status,
    ).toBe(200)
    expect(searched?.repoIds).toEqual([2])
    const missing = await rpc('task/search', { query: 'x', repoIds: [999] }, C.token)
    expect(missing.response.status).toBe(400)
    expect(missing.body.code).toBe('InvalidParams')
    searched = undefined
    await rpc('task/search', { query: 'x' }, C.token)
    expect(searched?.repoIds).toEqual([2])
  })

  it('附件：task 归属按库；null-task 仅上传者/超管', async () => {
    expect(
      (await rpc('attachment/get', { id: privateAttachment.id }, A.token)).response.status,
    ).toBe(200)
    expect(
      (await rpc('attachment/get', { id: privateAttachment.id }, C.token)).response.status,
    ).toBe(403)
    const orphan = await upload(C.token, 'orphan.txt')
    expect((await rpc('attachment/get', { id: orphan.id }, C.token)).response.status).toBe(200)
    expect((await rpc('attachment/get', { id: orphan.id }, A.token)).response.status).toBe(403)
    await target.client.query('UPDATE attachments SET "createdByUserId"=NULL WHERE id=$1', [
      orphan.id,
    ])
    clearRepoVisibilityCache()
    expect((await rpc('attachment/get', { id: orphan.id }, C.token)).response.status).toBe(403)
    expect((await rpc('attachment/get', { id: orphan.id }, S.token)).response.status).toBe(200)
  })

  it('agent(Computer token + caller session) 上传落 owner userId', async () => {
    const form = new FormData()
    form.set('file', new Blob(['agent-bytes']), 'agent.txt')
    form.set('taskId', '1')
    const response = await fetch(base + '/api/attachment/upload', {
      method: 'POST',
      headers: {
        authorization: 'Computer ' + '1.' + 'A'.repeat(43),
        'x-beecodeai-caller-session-id': '1',
      },
      body: form,
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { id: string }
    const row = await target.one<{ createdByUserId: number | null }>(
      'SELECT "createdByUserId" FROM attachments WHERE id=$1',
      [body.id],
    )
    expect(row?.createdByUserId).toBe(A.id)
  })

  it('文件令牌签发/消费按可见性；撤权后旧令牌失效', async () => {
    expect(
      (await rpc('file/createAccessUrl', { ref: privateAttachment.attachmentRef }, C.token))
        .response.status,
    ).toBe(403)
    const created = await rpc(
      'file/createAccessUrl',
      { ref: privateAttachment.attachmentRef },
      B.token,
    )
    expect(created.response.status).toBe(200)
    const accessPath = String(created.body.accessPath)
    expect((await fetch(base + accessPath)).status).toBe(200)
    await rpc('repo/removeMember', { repoId: 1, userId: B.id }, A.token)
    clearRepoVisibilityCache()
    expect((await fetch(base + accessPath)).status).toBe(403)
  })

  it('Workfile 字节：签发与消费按库可见性', async () => {
    const ref = 'mention://workfile/1/1.md'
    expect((await rpc('file/createAccessUrl', { ref }, C.token)).response.status).toBe(403)
    const created = await rpc('file/createAccessUrl', { ref }, B.token)
    expect(created.response.status).toBe(200)
    const accessPath = String(created.body.accessPath)
    await rpc('repo/removeMember', { repoId: 1, userId: B.id }, A.token)
    clearRepoVisibilityCache()
    expect((await fetch(base + accessPath)).status).toBe(403)
  })

  it('跨库 parentTitle 与 child_event 读侧按库可见性降级', async () => {
    expect((await rpc('task/get', { id: 2 }, C.token)).body.parentTitle).toBeNull()
    expect((await rpc('task/get', { id: 2 }, A.token)).body.parentTitle).toBe('Private task')
    await db.orm.insert(taskEvents).values({
      id: 900,
      taskId: 2,
      type: 'child_event',
      authorType: 'system',
      createdAt: 1,
      content:
        '[子任务「SecretChild」approve-proposal：discussing → developing](mention://taskevent/1/1)',
      relatedTaskId: 1,
      workflowAction: 'approve-proposal',
      oldStage: 'discussing',
      newStage: 'developing',
    })
    const childC = (
      (await rpc('task/getEvents', { taskId: 2 }, C.token)).body.items as Array<
        Record<string, unknown>
      >
    ).find((e) => e.type === 'child_event')
    expect(childC).toBeDefined()
    expect(String(childC?.content)).not.toContain('SecretChild')
    expect(childC?.newStage).toBeUndefined()
    expect(childC?.workflowAction).toBeUndefined()
    const childA = (
      (await rpc('task/getEvents', { taskId: 2 }, A.token)).body.items as Array<
        Record<string, unknown>
      >
    ).find((e) => e.type === 'child_event')
    expect(String(childA?.content)).toContain('SecretChild')
    expect(childA?.newStage).toBe('developing')
  })

  it('D8：task/create 与 comment 两处剔除不可读引用', async () => {
    const desc = '[repo](mention://repo/1) [cred](mention://credential/' + credentialId + ')'
    const asC = await rpc('task/create', { repoId: 2, title: 'C task', description: desc }, C.token)
    expect(asC.body.referencedRepoIds).toEqual([])
    expect(asC.body.credentialIds).toEqual([])
    const asA = await rpc('task/create', { repoId: 2, title: 'A task', description: desc }, A.token)
    expect(asA.body.referencedRepoIds).toEqual([1])
    expect(asA.body.credentialIds).toEqual([credentialId])
    await rpc('comment/create', { taskId: 2, content: 'see [repo](mention://repo/1)' }, C.token)
    const refreshed = await rpc('task/get', { id: 2 }, C.token)
    expect(refreshed.body.referencedRepoIds).not.toContain(1)
  })

  it('memory/list repo scope 只返回可见库正文', async () => {
    await rpc(
      'memory/add',
      {
        authorType: 'human',
        scope: 'repo',
        repoId: 1,
        name: 'secret-memory',
        contents: ['TOPSECRET'],
      },
      A.token,
    )
    const asA = await rpc(
      'memory/list',
      { authorType: 'human', scopes: ['repo'], repoId: 1 },
      A.token,
    )
    expect(JSON.stringify(asA.body)).toContain('TOPSECRET')
    const asC = await rpc(
      'memory/list',
      { authorType: 'human', scopes: ['repo'], repoId: 1 },
      C.token,
    )
    expect((asC.body.items as unknown[]).length).toBe(0)
  })

  it('WS subscribe/subscribe-task 在订阅入口判定', async () => {
    const wsC = await connect(C.token)
    const deniedTask = nextJson(wsC)
    wsC.send(JSON.stringify({ type: 'subscribe-task', requestId: 'r1', taskId: 1 }))
    const frameTask = await deniedTask
    expect(frameTask.ok).toBe(false)
    expect((frameTask.error as { code: string }).code).toBe('PermissionDenied')
    const deniedSession = nextJson(wsC)
    wsC.send(JSON.stringify({ type: 'subscribe', requestId: 'r2', sessionId: 1 }))
    const frameSession = await deniedSession
    expect(frameSession.ok).toBe(false)
    expect((frameSession.error as { code: string }).code).toBe('PermissionDenied')
    wsC.close()
    const wsB = await connect(B.token)
    const allowed = nextJson(wsB)
    wsB.send(JSON.stringify({ type: 'subscribe-task', requestId: 'r3', taskId: 1 }))
    expect((await allowed).ok).toBe(true)
    wsB.close()
  })

  it('WS task-event 投影对不可读 child_event 同样脱敏', async () => {
    await db.orm.insert(taskEvents).values({
      id: 901,
      taskId: 2,
      type: 'child_event',
      authorType: 'system',
      createdAt: 1,
      content:
        '[子任务「SecretChild」approve-proposal：discussing → developing](mention://taskevent/1/1)',
      relatedTaskId: 1,
      workflowAction: 'approve-proposal',
      oldStage: 'discussing',
      newStage: 'developing',
    })
    const ws = await connect(C.token)
    const frameP = collectFrames(
      ws,
      (frame) =>
        frame.type === 'task-event' && (frame.event as { type?: string })?.type === 'child_event',
    )
    ws.send(JSON.stringify({ type: 'subscribe-task', requestId: 'rw', taskId: 2, lastEventId: 0 }))
    const event = (await frameP).event as Record<string, unknown>
    expect(String(event.content)).not.toContain('SecretChild')
    expect(event.newStage).toBeUndefined()
    expect(event.workflowAction).toBeUndefined()
    ws.close()
  })

  it('可见集缓存 TTL：外部写不立即生效，清缓存后生效', async () => {
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    await target.client.query("UPDATE repos SET visibility='internal' WHERE id=1")
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(403)
    clearRepoVisibilityCache()
    expect((await rpc('repo/get', { id: 1 }, C.token)).response.status).toBe(200)
  })
})

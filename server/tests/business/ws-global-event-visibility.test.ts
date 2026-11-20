import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { planSessionTargetInTransaction } from '../../src/session-planner.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

type Human = { token: string; userId: number }
type Frame = Record<string, any>

/**
 * WS 全局事件可见性（跨团队通知泄露修复）：
 * 判定与 HTTP 读权限同义——团队成员 / 设备 owner / 超管；system 团队不投递；
 * 实体删除通知（repo.updated / computer.updated）必须到达原可见人。
 */
describe('WS global event visibility', () => {
  let target: OpenTestDatabase
  let db: ServerDatabase
  let deps: ServerDependencies
  let server: Server
  let base: string
  let root: string
  let sockets: WebSocket[]

  const rpc = async (method: string, body: unknown, token: string) => {
    const response = await fetch(base + '/api/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...humanHeaders(token) },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  const seedHuman = async (account: string, superAdmin = false): Promise<Human> => {
    const token = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(token, 'utf8').digest()
    const now = Date.now()
    const [user] = await target.query<{ id: number }>(
      'INSERT INTO "users" ("account","displayName","status","isSuperAdmin","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$5) RETURNING "id"',
      [account, account, 'active', superAdmin, now],
    )
    if (!user) throw new Error('seed user failed')
    await target.query(
      'INSERT INTO "authSessions" ("userId","tokenHash","createdAt") VALUES ($1,$2,$3)',
      [user.id, tokenHash, now],
    )
    await target.query(
      'INSERT INTO "teams" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,$2,$3,$3)',
      [user.id, 'personal-' + user.id, now],
    )
    return { token, userId: Number(user.id) }
  }

  const personalTeam = async (userId: number): Promise<number> => {
    const rows = await target.query<{ id: number }>(
      'SELECT "id" FROM "teams" WHERE "ownerUserId"=$1 ORDER BY "id" LIMIT 1',
      [userId],
    )
    if (!rows[0]) throw new Error('team missing')
    return Number(rows[0].id)
  }

  const connect = (token: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/ws/stream', [
        'beecodeai.session',
        'beecodeai.token.' + token,
      ])
      sockets.push(ws)
      ws.once('open', () => resolve(ws))
      ws.once('error', reject)
    })

  const frames = (ws: WebSocket) => {
    const out: Frame[] = []
    ws.on('message', (raw) => out.push(JSON.parse(raw.toString()) as Frame))
    return out
  }

  const events = (out: Frame[]) =>
    out.filter((x) => x.type === 'global-event').map((x) => x.event as Frame)

  const waitFor = async (check: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() >= deadline) throw new Error('condition timeout')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  /** 给一小段时间收集本来就不该出现的事件。 */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 250))

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'ws-visibility-'))
    target = await openTestDatabase('ws_global_visibility')
    db = target.database
    sockets = []
    clearRepoVisibilityCache()
    deps = createServerDependencies(db, {
      daemonTransport: createTestDaemonTransport(db),
      publicUrl: 'http://center.test',
      attachmentDir: join(root, 'attachments'),
      daemonTimeoutMs: 100,
    })
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    attachStreamWebSocket(server, deps)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    base = 'http://127.0.0.1:' + address.port
  })

  afterEach(async () => {
    for (const ws of sockets) ws.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await deps.coordinator.stop()
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })

  const seedWorld = async () => {
    const a = await seedHuman('owner@example.test')
    const b = await seedHuman('outsider@example.test')
    const c = await seedHuman('member@example.test')
    const admin = await seedHuman('admin@example.test', true)
    const teamId = await personalTeam(a.userId)
    await target.query(
      'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES ($1,$2,1,1)',
      [teamId, c.userId],
    )
    // Agent 编制：库共享 agentIds 决定「可分配到任务的 Agent」范围。
    await target.query('UPDATE "teams" SET "agentIds"=$2 WHERE "id"=$1', [
      teamId,
      JSON.stringify([1]),
    ])
    await target.query(
      'INSERT INTO "repos" ("id","teamId","name","repoType","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
      [teamId, 'repo-1', 'empty'],
    )
    await target.query(
      'INSERT INTO "tasks" ("id","repoId","teamId","title","description","status","createdAt","updatedAt") VALUES (1,1,$1,$2,$3,$4,1,1)',
      [teamId, 'T', '', 'open'],
    )
    // 电脑属于 B（团队外的人）：验证会话的设备 owner 豁免与电脑删除通知。
    await target.query(
      'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
      [b.userId, 'B-PC', computerTokenHash('1.' + Buffer.alloc(32, 0x71).toString('base64url'))],
    )
    setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
    await target.query(
      'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$1,1,$2,1,1)',
      ['Agent 1', 'claude'],
    )
    await target.syncIdentities()
    await encryptSeededSecrets(db.orm)
    return { a, b, c, admin, teamId }
  }

  it('task.created 只投递给团队成员与超管，团队外用户收不到且 HTTP 仍 403', async () => {
    const { a, b, c, admin, teamId } = await seedWorld()
    const [wa, wb, wc, wadmin] = await Promise.all([
      connect(a.token),
      connect(b.token),
      connect(c.token),
      connect(admin.token),
    ])
    const fa = frames(wa)
    const fb = frames(wb)
    const fc = frames(wc)
    const fadmin = frames(wadmin)

    const created = await rpc('task/create', { repoId: 1, title: '私有任务' }, a.token)
    expect(created.status).toBe(200)
    const taskId = Number(created.body.id)
    await waitFor(() =>
      [fa, fc, fadmin].every((f) =>
        events(f).some((e) => e.type === 'task.created' && Number(e.taskId) === taskId),
      ),
    )
    // 事件负载必须带完整归属（真实写入路径：task/create -> committed-changes）。
    const createdEvent = events(fa).find(
      (e) => e.type === 'task.created' && Number(e.taskId) === taskId,
    )
    expect(Number(createdEvent?.teamId)).toBe(teamId)
    expect(Number(createdEvent?.repoId)).toBe(1)
    await settle()
    expect(events(fb)).toHaveLength(0)
    // 同一场景的双通道断言：B 的 HTTP 读同样被拒。
    expect((await rpc('task/get', { id: taskId }, b.token)).status).toBe(403)
    expect((await rpc('task/get', { id: taskId }, a.token)).status).toBe(200)
    expect(Number(created.body.teamId)).toBe(teamId)
  })

  it('会话事件按「团队成员 或 设备 owner」投递', async () => {
    const { a, b, admin } = await seedWorld()
    const [wa, wb, wadmin] = await Promise.all([
      connect(a.token),
      connect(b.token),
      connect(admin.token),
    ])
    const fa = frames(wa)
    const fb = frames(wb)
    const fadmin = frames(wadmin)

    // 任务已含这个跑在 B 电脑上的 Agent：B 不是团队成员，但是设备 owner。
    // 直接播种任务成员再让协调器建会话，走的是生产的会话写入路径（三列归属由 planner 写入）。
    await target.query('UPDATE "tasks" SET "agentIds"=$1, "executorAgentId"=1 WHERE "id"=1', [
      JSON.stringify([1]),
    ])
    // 用生产的 planner 在事务里建会话：三列归属由 planner 写入，事件经 committed-changes 发布。
    await deps.committedChanges.transaction(db.orm, async (tx, changes) => {
      await planSessionTargetInTransaction(tx, 1, Date.now(), {}, changes)
    })
    const sessionRows = await target.query<Record<string, any>>(
      'SELECT * FROM "sessions" WHERE "taskId"=1',
    )
    expect(sessionRows).toHaveLength(1)
    expect(Number(sessionRows[0]?.teamId)).toBeGreaterThan(0)
    expect(Number(sessionRows[0]?.ownerUserId)).toBe(b.userId)
    expect(Number(sessionRows[0]?.repoId)).toBe(1)
    await waitFor(
      () =>
        events(fa).some((e) => e.type === 'session.created') &&
        events(fb).some((e) => e.type === 'session.created') &&
        events(fadmin).some((e) => e.type === 'session.created'),
    )
    const sessionEvent = events(fb).find((e) => e.type === 'session.created')
    // 三列归属都由 planner 在真实写入路径上写入，并随事件发出。
    expect(Number(sessionEvent?.ownerUserId)).toBe(b.userId)
    expect(Number(sessionEvent?.teamId)).toBe(1)
    expect(Number(sessionEvent?.repoId)).toBe(1)
    // 设备 owner 也能通过 HTTP 读该会话（两条通道判定一致）。
    const sessionId = Number(sessionEvent?.sessionId)
    expect((await rpc('session/get', { sessionId }, b.token)).status).toBe(200)
  })

  it('system 团队的事件对任何人都不投递（含超管），但 HTTP 仍可按 id 读', async () => {
    const { a, admin } = await seedWorld()
    const [wa, wadmin] = await Promise.all([connect(a.token), connect(admin.token)])
    const fa = frames(wa)
    const fadmin = frames(wadmin)

    await target.query(
      'INSERT INTO "teams" ("id","ownerUserId","name","isSystem","createdAt","updatedAt") VALUES (900,$1,$2,true,1,1)',
      [admin.userId, 'systemtest'],
    )
    await target.query(
      'INSERT INTO "repos" ("id","teamId","name","repoType","createdAt","updatedAt") VALUES (900,900,$1,$2,1,1)',
      ['system-repo', 'empty'],
    )
    await target.query(
      'INSERT INTO "tasks" ("id","repoId","teamId","title","description","status","createdAt","updatedAt") VALUES (900,900,900,$1,$2,$3,1,1)',
      ['self-test', '', 'open'],
    )
    // system 团队任务对任何登录用户可读，所以 A 能写；写入会产生 task.updated 事件。
    const updated = await rpc('task/update', { id: 900, title: 'self-test-2' }, a.token)
    expect(updated.status).toBe(200)
    await settle()
    expect(events(fa)).toHaveLength(0)
    expect(events(fadmin)).toHaveLength(0)
    // HTTP 读仍然放行（两条口径有意不同：广播最小暴露，按 id 读保留自检能力）。
    expect((await rpc('task/get', { id: 900 }, a.token)).status).toBe(200)
  })

  it('库软删：repo.updated 到达超管，关闭任务的关联事件被丢弃，团队成员按既有约定断连收敛', async () => {
    const { a, b, c, admin } = await seedWorld()
    const [wa, wc, wadmin] = await Promise.all([
      connect(a.token),
      connect(c.token),
      connect(admin.token),
    ])
    const fb = frames(await connect(b.token))
    const fa = frames(wa)
    const fc = frames(wc)
    const fadmin = frames(wadmin)
    const closedC = new Promise<number>((resolve) => wc.once('close', (code) => resolve(code)))

    expect((await rpc('repo/delete', { id: 1 }, a.token)).status).toBe(200)
    // 超管不在该团队的 accessChanges 名单里，能稳定收到删除通知。
    await waitFor(() => events(fadmin).some((e) => e.type === 'repo.updated'))
    // 关闭任务产生的事件在库已软删之后发布，应当被丢弃。
    expect(events(fadmin).filter((e) => e.type === 'task.updated')).toHaveLength(0)
    // 团队成员仍按既有约定被 accessChanges 断连（4003），重连后重新拉列表即可收敛。
    expect(await closedC).toBe(4003)
    await settle()
    expect(events(fa).filter((e) => e.type === 'task.updated')).toHaveLength(0)
    expect(events(fc).filter((e) => e.type === 'task.updated')).toHaveLength(0)
    expect(events(fb)).toHaveLength(0)
  })

  it('删除电脑的事件到达 owner 与超管，其他人收不到', async () => {
    const { a, b, admin } = await seedWorld()
    const [wa, wb, wadmin] = await Promise.all([
      connect(a.token),
      connect(b.token),
      connect(admin.token),
    ])
    const fa = frames(wa)
    const fb = frames(wb)
    const fadmin = frames(wadmin)

    expect((await rpc('computer/delete', { id: 1 }, b.token)).status).toBe(200)
    await waitFor(
      () =>
        events(fb).some((e) => e.type === 'computer.updated') &&
        events(fadmin).some((e) => e.type === 'computer.updated'),
    )
    await settle()
    expect(events(fa)).toHaveLength(0)
  })

  it('同一用户多条连接共享一次作用域查询（扇出不放大查询）', async () => {
    const { a, c } = await seedWorld()
    const [wa1, wa2, wc] = await Promise.all([connect(a.token), connect(a.token), connect(c.token)])
    const fa1 = frames(wa1)
    const fa2 = frames(wa2)
    const fc = frames(wc)
    clearRepoVisibilityCache()

    const orm = db.orm as unknown as { $client?: { query: (...args: any[]) => unknown } }
    const pool = orm.$client
    if (!pool) throw new Error('pg pool not accessible')
    const original = pool.query.bind(pool) as (...args: any[]) => unknown
    let teamQueries = 0
    let repoQueries = 0
    pool.query = ((...args: any[]) => {
      const first = args[0]
      const text =
        typeof first === 'string'
          ? first
          : String((first as { text?: string } | undefined)?.text ?? '')
      if (text.includes('from "teams"')) teamQueries += 1
      if (text.includes('from "repos"')) repoQueries += 1
      return original(...args)
    }) as typeof pool.query
    try {
      // 直接发布一条事件：只统计过滤阶段，不混入 RPC 自身的判权查询。
      deps.globalEvents.publish({ type: 'task.updated', taskId: 1, teamId: 1, repoId: 1 })
      await waitFor(() =>
        [fa1, fa2, fc].every((f) => events(f).some((e) => e.type === 'task.updated')),
      )
    } finally {
      pool.query = original as typeof pool.query
    }
    // 团队集合按 userId 查：A 的两条连接共享一次、C 一次 —— 与连接数无关（3 条连接只 2 次）。
    expect(teamQueries).toBe(2)
    // 库状态每事件一次（3 条连接只 1 次）。
    expect(repoQueries).toBe(1)
  })

  it('库换团队：会话归属跟着走，旧团队成员收不到、新团队成员收得到', async () => {
    const { c, admin, teamId } = await seedWorld()
    // 目标任务先有一个跑在 B 电脑上的会话（teamId 初始为旧团队）。
    await target.query('UPDATE "tasks" SET "agentIds"=$1, "executorAgentId"=1 WHERE "id"=1', [
      JSON.stringify([1]),
    ])
    await deps.committedChanges.transaction(db.orm, async (tx, changes) => {
      await planSessionTargetInTransaction(tx, 1, Date.now(), {}, changes)
    })
    const [before] = await target.query<Record<string, any>>(
      'SELECT "teamId","ownerUserId" FROM "sessions" WHERE "taskId"=1',
    )
    expect(Number(before?.teamId)).toBe(teamId)

    // 新团队 + 只属于新团队的成员 D。
    const [newTeam] = await target.query<{ id: number }>(
      'INSERT INTO "teams" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,$2,1,1) RETURNING "id"',
      [admin.userId, 'target-team'],
    )
    const newTeamId = Number(newTeam?.id)
    const d = await seedHuman('newcomer@example.test')
    await target.query(
      'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES ($1,$2,1,1)',
      [newTeamId, d.userId],
    )
    await target.query('UPDATE "teams" SET "ownerUserId"=$2 WHERE "id"=$1', [newTeamId, d.userId])

    // 超管执行换团队（旧团队 owner 对目标团队没有治理权）。
    const moved = await rpc('repo/update', { id: 1, teamId: newTeamId }, admin.token)
    expect(moved.status).toBe(200)

    // 归属必须同步：任务与会话都指向新团队。
    const [taskRow] = await target.query<Record<string, any>>(
      'SELECT "teamId" FROM "tasks" WHERE "id"=1',
    )
    const [sessionRow] = await target.query<Record<string, any>>(
      'SELECT "teamId" FROM "sessions" WHERE "taskId"=1',
    )
    expect(Number(taskRow?.teamId)).toBe(newTeamId)
    expect(Number(sessionRow?.teamId)).toBe(newTeamId)

    // 换团队之后再连：旧成员 C 与新成员 D，两条都是新连接，排除旧连接与缓存窗口。
    clearRepoVisibilityCache()
    const [wc, wd] = await Promise.all([connect(c.token), connect(d.token)])
    const fc = frames(wc)
    const fd = frames(wd)

    // 双通道一致性：旧团队成员 HTTP 403，新团队成员 200。
    expect((await rpc('session/get', { sessionId: 1 }, c.token)).status).toBe(403)
    expect((await rpc('session/get', { sessionId: 1 }, d.token)).status).toBe(200)

    // 新成员关会话 → 产生 session.updated；只有新团队收到。
    expect((await rpc('session/close', { sessionId: 1 }, d.token)).status).toBe(200)
    await waitFor(() => events(fd).some((e) => e.type === 'session.updated'))
    const delivered = events(fd).find((e) => e.type === 'session.updated')
    expect(Number(delivered?.teamId)).toBe(newTeamId)
    await settle()
    expect(events(fc)).toHaveLength(0)
  })
})

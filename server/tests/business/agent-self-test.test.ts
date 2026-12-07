import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runAgentSelfTest } from '../../src/agent-self-test.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { DaemonClient, DaemonClientError, type DaemonTransport } from '../../src/daemon-client.js'
import { tasks } from '../../src/db/schema.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { ensureSystemTestRepo } from '../../src/system-test-repo.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const SELF_TEST_REPLY = '收到'
const DEAD_CODE = 'RUNTIME_WORKER_START_FAILED'
const RUNTIME_MESSAGE = 'DeepSeek Harness 不可用：dsh 未安装或无法启动'

type SendFrame = (value: unknown) => Promise<void>
type RelayFn = (
  deps: unknown,
  sessionId: number,
  lastSeq: number,
  requestId: string,
  controller: AbortController,
  sendFrame: SendFrame,
) => Promise<void>

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function setupTestDatabase(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`))
  const target = await openTestDatabase(prefix.replaceAll('-', '_'))
  cleanups.push(async () => {
    await target.cleanup()
    rmSync(root, { recursive: true, force: true })
  })
  await target.client.query(`
    INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt")
    VALUES (1,'self-test@test','Self Test','active','x',true,1,1);
    INSERT INTO "computers"
      ("id", "ownerUserId", "name", "tokenHash", "createdAt", "updatedAt")
    VALUES (1, 1, 'C', decode('${computerTokenHash('1.' + Buffer.alloc(32, 0x71).toString('base64url')).toString('hex')}','hex'), 1, 1);
    INSERT INTO "agents"
      ("id", "computerId", "name", "description", "providerId", "runtimeType",
       "builtinModel", "order", "createdAt", "updatedAt")
    VALUES (1, 1, 'A', '', NULL, 'claude', '', NULL, 1, 1);
  `)
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  return { target, database: target.database }
}

async function systemTeamId(target: OpenTestDatabase): Promise<number> {
  const row = await target.one<{ id: number }>(`SELECT "id" FROM "teams" WHERE "isSystem"`)
  if (!row) throw new Error('system team missing')
  return row.id
}

/** The self-test Task is dedicated to one run, so any `收到` comment by the Agent completes it. */
async function insertSelfTestComment(
  target: OpenTestDatabase,
  sessionId: number,
  agentId = 1,
  content = SELF_TEST_REPLY,
) {
  const task = await target.one<{ taskId: number }>(
    `SELECT "taskId" FROM "sessions" WHERE "id" = $1`,
    [sessionId],
  )
  if (!task) throw new Error('self-test task missing')
  await target.client.query(
    `INSERT INTO "taskEvents"
       ("taskId", "type", "authorId", "authorType", "authorTaskId", "createdAt", "content")
     VALUES ($1, 'comment', $2, 'agent', $1, 2, $3)`,
    [task.taskId, agentId, content],
  )
}

async function insertCommentOnCopiedTask(
  target: OpenTestDatabase,
  agentId = 1,
  content = SELF_TEST_REPLY,
) {
  const { repoId } = await ensureSystemTestRepo(target.database.orm)
  const [otherTask] = await target.database.orm
    .insert(tasks)
    .values({
      repoId,
      teamId: await systemTeamId(target),
      title: 'Other self-test',
      description: '',
      status: 'open',
      agentIds: [agentId],
      executorAgentId: agentId,
      createdAt: 2,
      updatedAt: 2,
      workflowStage: 'developing',
    })
    .returning({ id: tasks.id })
  if (!otherTask) throw new Error('other task missing')
  await target.client.query(
    `INSERT INTO "taskEvents"
       ("taskId", "type", "authorId", "authorType", "authorTaskId", "createdAt", "content")
     VALUES ($1, 'comment', $2, 'agent', $1, 2, $3)`,
    [otherTask.id, agentId, content],
  )
}

function sendSubscribe(sendFrame: SendFrame, requestId: string) {
  return sendFrame({
    type: 'subscribe-response',
    requestId,
    ok: true,
    result: { status: 'idle' },
  })
}

function sendTurnEnded(sendFrame: SendFrame, sessionId: number, seq: number) {
  return sendFrame({
    type: 'session-event',
    event: {
      type: 'TurnEnded',
      sessionId,
      seq,
      data: { type: 'TurnEnded', outcome: 'completed' },
    },
  })
}

function sendRealtimeTerminal(
  sendFrame: SendFrame,
  sessionId: number,
  seq: number,
  data: Record<string, unknown>,
) {
  return sendFrame({
    type: 'session-event',
    event: { type: 'SessionTerminated', sessionId, seq, data },
  })
}

/** Simulates the Daemon projecting the runtime's own close as the canonical Session status. */
async function projectEnded(target: OpenTestDatabase, sessionId: number) {
  await target.client.query(`UPDATE "sessions" SET "lastStatus"='ended' WHERE "id"=$1`, [sessionId])
}

function daemonClient() {
  return {
    ensure: vi.fn(async () => ({
      status: 'accepted',
      lastStatus: 'preparing',
      disposition: 'started',
    })),
    eventsAvailable: vi.fn(async () => ({ status: 'accepted' })),
    status: vi.fn(async (_computerId: number, sessionIds: number[]) => ({
      sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
    })),
    stop: vi.fn(async (_computerId: number, _request: { sessionId: number; reason: string }) => ({
      status: 'already_stopped',
    })),
    transient: vi.fn(
      async (
        _computerId: number,
        _action: string,
        _body: { taskId: number },
        _schema: unknown,
        _requestId: string,
        _signal: unknown,
        _timeoutMs: number,
      ) => ({ status: 'cleaned' }),
    ),
    messages: vi.fn(async (_computerId: number, _sessionId: number, _afterSeq: number) => ({
      events: [] as unknown[],
      nextCursor: 0,
      hasMore: false,
    })),
  }
}

type DaemonClientMock = ReturnType<typeof daemonClient>

function contextFor(target: OpenTestDatabase, client: DaemonClientMock) {
  return {
    requestId: 'r',
    deps: {
      db: target.database,
      daemonClient: client,
      statusProjector: {},
      secretBox: createSecretBox(),
    },
  } as unknown as HandlerCtx
}

async function hiddenTaskCount(target: OpenTestDatabase) {
  return target.one<{ count: number }>(
    `SELECT count(*)::int AS count FROM "tasks" WHERE "teamId" = $1`,
    [await systemTeamId(target)],
  )
}
/** The self-test Task rows retained in the system team, oldest first. */
async function selfTestTasks(target: OpenTestDatabase) {
  return target.query<{ id: number; status: string; closedAt: string | null; timezone: string }>(
    `SELECT "id", "status", "closedAt", "timezone" FROM "tasks" WHERE "teamId" = $1 ORDER BY "id"`,
    [await systemTeamId(target)],
  )
}

/** A successful or failed self-test retains its Task row and marks it closed. */
async function expectSelfTestTaskClosed(target: OpenTestDatabase) {
  const rows = await selfTestTasks(target)
  expect(rows).toHaveLength(1)
  const [task] = rows
  if (!task) throw new Error('self-test task missing')
  expect(task.status).toBe('closed')
  expect(task.closedAt).not.toBeNull()
  expect(Number(task.closedAt)).toBeGreaterThan(0)
  // 自检任务直接插入，不经过 task/create：必须显式写时区，不依赖 DB 默认值。
  expect(task.timezone.length).toBeGreaterThan(0)
  return task
}

/** Subscribe, then report a closed terminal, completed turn and `收到` comment over normal EOF. */
function successfulRelay(target: OpenTestDatabase): RelayFn {
  return async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
    await sendSubscribe(sendFrame, requestId)
    await sendTurnEnded(sendFrame, sessionId, 1)
    await insertSelfTestComment(target, sessionId)
    await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    await projectEnded(target, sessionId)
  }
}

function deadRelay(): RelayFn {
  return async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
    await sendSubscribe(sendFrame, requestId)
    await sendRealtimeTerminal(sendFrame, sessionId, 1, {
      reason: 'dead',
      error: { code: DEAD_CODE, message: RUNTIME_MESSAGE },
    })
  }
}

it('orchestrates a self-closed Runtime over normal EOF with an independent status ACK', async () => {
  const { target } = await setupTestDatabase('agent_self_test')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(successfulRelay(target))
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({
    ok: true,
    agentComment: SELF_TEST_REPLY,
    commentObserved: true,
    turnCompleted: true,
    terminalClosed: true,
    statusAcked: true,
    relayDrained: true,
  })
  expect(client.stop).toHaveBeenCalledTimes(1)
  // The self-test Task row is retained (hidden from lists by the system team) and closed.
  expect(client.transient).not.toHaveBeenCalled()
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  await expectSelfTestTaskClosed(target)
})

it('returns the Runtime failure message unchanged for a dead terminal over normal EOF', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_eof')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      message: `智能体自检失败：${RUNTIME_MESSAGE}`,
      data: { runtimeError: { code: DEAD_CODE, message: RUNTIME_MESSAGE } },
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
  expect(client.transient).not.toHaveBeenCalled()
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  await expectSelfTestTaskClosed(target)
})

it('keeps a Runtime message with punctuation and Chinese intact', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_message')
  const client = daemonClient()
  const message = '启动失败：dsh 不存在（exit 127）；请检查登录 PATH'
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendRealtimeTerminal(sendFrame, sessionId, 1, {
        reason: 'dead',
        error: { code: 'RUNTIME_WORKER_START_FAILED', message },
      })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      message: `智能体自检失败：${message}`,
      data: { runtimeError: { code: 'RUNTIME_WORKER_START_FAILED', message } },
    },
  )
})

it('accepts a self-test reply that only contains the expected text', async () => {
  const { target } = await setupTestDatabase('agent_self_test_reply_contains')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId, 1, '已收到，自检完成')
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
    },
  )
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({
    ok: true,
    commentObserved: true,
    agentComment: '已收到，自检完成',
  })
})

it('does not count a reply that contains no expected text', async () => {
  const { target } = await setupTestDatabase('agent_self_test_reply_missing')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId, 1, '知道了')
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: '智能体自检缺少回复评论',
    },
  )
})

it('does not count a reply from another Agent on the same Task', async () => {
  const { target } = await setupTestDatabase('agent_self_test_reply_other_agent')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId, 2)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: '智能体自检缺少回复评论',
    },
  )
})

it('does not count a reply from another Task', async () => {
  const { target } = await setupTestDatabase('agent_self_test_reply_other_task')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertCommentOnCopiedTask(target)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: '智能体自检缺少回复评论',
    },
  )
})

it('reads the persisted dead terminal when preparation already failed', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_prep')
  const client = daemonClient()
  client.status.mockImplementation(async (_computerId, sessionIds) => ({
    sessions: [{ sessionId: sessionIds[0], lastStatus: 'failed' }],
  }))
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      data: { runtimeError: { code: DEAD_CODE } },
    },
  )
  expect(client.eventsAvailable).not.toHaveBeenCalled()
  expect(client.stop).not.toHaveBeenCalled()
})

it('keeps Runtime failure when partial success evidence arrived before the dead terminal', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_after_success')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, {
        reason: 'dead',
        error: { code: DEAD_CODE, message: RUNTIME_MESSAGE },
      })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
})

it.each(['SessionTerminated'] as const)(
  'classifies the %s wire form for both closed and dead terminals',
  async (wire) => {
    const send = sendRealtimeTerminal
    const { target } = await setupTestDatabase(`agent_self_test_wire_${wire.toLowerCase()}`)
    const client = daemonClient()
    const successRelay = vi.fn<RelayFn>(
      async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
        await sendSubscribe(sendFrame, requestId)
        await sendTurnEnded(sendFrame, sessionId, 1)
        await insertSelfTestComment(target, sessionId)
        await send(sendFrame, sessionId, 2, { reason: 'closed' })
        await projectEnded(target, sessionId)
      },
    )
    const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, successRelay)
    expect(result.terminalClosed).toBe(true)

    const { target: deadTarget } = await setupTestDatabase(
      `agent_self_test_wire_dead_${wire.toLowerCase()}`,
    )
    const deadClient = daemonClient()
    const deadRelayFn = vi.fn<RelayFn>(
      async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
        await sendSubscribe(sendFrame, requestId)
        await send(sendFrame, sessionId, 1, {
          reason: 'dead',
          error: { code: DEAD_CODE, message: RUNTIME_MESSAGE },
        })
      },
    )
    await expect(
      runAgentSelfTest(contextFor(deadTarget, deadClient), 1, 2_000, deadRelayFn),
    ).rejects.toMatchObject({
      code: 'RuntimeUnavailable',
      data: { runtimeError: { code: DEAD_CODE, message: RUNTIME_MESSAGE } },
    })
  },
)

it.each([
  ['comment is missing', '智能体自检缺少回复评论', false, true],
  ['turn completion is missing', '智能体自检缺少回合结束事件', true, false],
  ['comment and turn completion are missing', '智能体自检缺少回复评论和回合结束事件', false, false],
] as const)(
  'reports %s when a closed Session ends by EOF',
  async (label, expected, withComment, withTurn) => {
    const { target } = await setupTestDatabase(
      `agent_self_test_missing_${label.replaceAll(' ', '_')}`,
    )
    const client = daemonClient()
    const relay = vi.fn<RelayFn>(
      async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
        await sendSubscribe(sendFrame, requestId)
        if (withTurn) await sendTurnEnded(sendFrame, sessionId, 1)
        if (withComment) await insertSelfTestComment(target, sessionId)
        await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      },
    )
    await expect(
      runAgentSelfTest(contextFor(target, client), 1, 2_000, relay),
    ).rejects.toMatchObject({
      code: 'OutcomeUnknown',
      message: expected,
    })
  },
)

it('skips eventsAvailable when catch-up already delivered the terminal', async () => {
  const { target } = await setupTestDatabase('agent_self_test_skip_events_available')
  const client = daemonClient()
  client.status.mockImplementation(async (_computerId, sessionIds) => ({
    sessions: [{ sessionId: sessionIds[0], lastStatus: 'ended' }],
  }))
  const relay = vi.fn<RelayFn>(successfulRelay(target))
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result.ok).toBe(true)
  expect(client.eventsAvailable).not.toHaveBeenCalled()
})

it('tolerates an in-flight eventsAvailable failure once the terminal was merged', async () => {
  const { target } = await setupTestDatabase('agent_self_test_events_available_race')
  const entered = deferred()
  const mayFail = deferred()
  const client = daemonClient()
  client.eventsAvailable.mockImplementation(async () => {
    entered.resolve()
    await mayFail.promise
    throw new DaemonClientError('DaemonRpcError', 'SessionNotFound: Session is not available', {
      status: 404,
      code: 'SessionNotFound',
      message: 'Session is not available',
    })
  })
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await entered.promise
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
      mayFail.resolve()
    },
  )
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({ ok: true, terminalClosed: true, statusAcked: true })
})

it('seals a tolerated terminal so a late opposite frame cannot flip the result', async () => {
  const { target } = await setupTestDatabase('agent_self_test_events_available_sealed')
  const entered = deferred()
  const mayFail = deferred()
  const client = daemonClient()
  client.eventsAvailable.mockImplementation(async () => {
    entered.resolve()
    await mayFail.promise
    throw new DaemonClientError('DaemonRpcError', 'SessionNotFound: Session is not available', {
      status: 404,
      code: 'SessionNotFound',
      message: 'Session is not available',
    })
  })
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await entered.promise
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
      mayFail.resolve()
      // Let the failure handler seal the snapshot before the contradictory frame arrives.
      await new Promise<void>((resolve) => setImmediate(resolve))
      await sendRealtimeTerminal(sendFrame, sessionId, 3, {
        reason: 'dead',
        error: { code: DEAD_CODE, message: RUNTIME_MESSAGE },
      })
    },
  )
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({ ok: true, terminalClosed: true, statusAcked: true })
})

it('preserves relay ended early when no terminal arrived', async () => {
  const { target } = await setupTestDatabase('agent_self_test_no_terminal')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, _sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: '智能体自检中继提前结束',
    },
  )
})

it('logs the persisted-terminal read failure and still reports relay ended early', async () => {
  // 真实 DaemonClient + 注入 transport（替身）：只有 session/messages 失败。
  // 真实 daemon 上“中继结束但 messages 失败”无法稳定构造，所以这里用替身 transport，
  // 但 handler、DaemonClient、错误映射与日志出口都是产品代码。
  const { target } = await setupTestDatabase('agent_self_test_terminal_read_failure')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  const transport: DaemonTransport = {
    isReachable: () => true,
    recordSuccess: () => {},
    fetcherFor: () => async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const action = new URL(url).pathname.replace('/api/daemon/', '')
      if (action === 'session/messages')
        return reply({ code: 'InternalError', message: 'terminal store unreadable' }, 500)
      const rawBody =
        init?.body !== undefined && init.body !== null
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : ''
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      if (action === 'session/ensure')
        return reply({ status: 'accepted', lastStatus: 'preparing', disposition: 'started' })
      if (action === 'session/status') {
        const ids = body.sessionIds as number[]
        // runtimePresent=false + ended：跳过 eventsAvailable，直接走到中继结束的补读分支。
        return reply({
          sessions: [
            { sessionId: ids[0], runtimePresent: false, lastStatus: 'ended', checkpoint: null },
          ],
        })
      }
      if (action === 'session/stop') return reply({ status: 'stopped' })
      return reply({ status: 'accepted' })
    },
  }
  const client = new DaemonClient({ transport })
  const relay = vi.fn<RelayFn>(
    async (_deps, _sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
    },
  )

  await expect(
    runAgentSelfTest(contextFor(target, client as unknown as DaemonClientMock), 1, 2_000, relay),
  ).rejects.toMatchObject({ code: 'OutcomeUnknown', message: '智能体自检中继提前结束' })
  expect(warn).toHaveBeenCalledWith(
    '[catch]',
    expect.objectContaining({
      scope: 'selfTest.terminalRead',
      message: 'terminal store unreadable',
    }),
  )
  warn.mockRestore()
})

it('recovers the persisted closed terminal when the live relay ends without one', async () => {
  const { target } = await setupTestDatabase('agent_self_test_terminal_catch_up')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await projectEnded(target, sessionId)
    },
  )
  client.messages.mockImplementation(async (_computerId, sessionId) => ({
    events: [
      {
        type: 'SessionTerminated',
        sessionId,
        seq: 2,
        data: { reason: 'closed', closeCause: 'close' },
      },
    ],
    nextCursor: 2,
    hasMore: false,
  }))
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({
    ok: true,
    terminalClosed: true,
    statusAcked: true,
  })
  expect(client.messages).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  await expectSelfTestTaskClosed(target)
})

it('keeps a failed self-test Task closed without blocking a later independent self-test', async () => {
  const { target } = await setupTestDatabase('agent_self_test_unknown')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      message: `智能体自检失败：${RUNTIME_MESSAGE}`,
    },
  )
  expect(client.transient).not.toHaveBeenCalled()
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  const retained = await target.one<{ taskId: number; sessionId: number }>(
    `SELECT "tasks"."id" AS "taskId", "sessions"."id" AS "sessionId"
     FROM "tasks"
     JOIN "sessions" ON "sessions"."taskId" = "tasks"."id"
     WHERE "tasks"."teamId" = $1`,
    [await systemTeamId(target)],
  )
  if (!retained) throw new Error('retained self-test records missing')
  await expectSelfTestTaskClosed(target)

  const successfulClient = daemonClient()
  const successfulRelayRun = vi.fn<RelayFn>(successfulRelay(target))
  const result = await runAgentSelfTest(
    contextFor(target, successfulClient),
    1,
    2_000,
    successfulRelayRun,
  )
  expect(result.taskId).not.toBe(retained.taskId)
  expect(
    await target.one(`SELECT "status" FROM "tasks" WHERE "id" = $1`, [retained.taskId]),
  ).toEqual({
    status: 'closed',
  })
  expect(await hiddenTaskCount(target)).toEqual({ count: 2 })
  const tasks = await selfTestTasks(target)
  expect(tasks).toHaveLength(2)
  for (const task of tasks) {
    expect(task.status).toBe('closed')
    expect(task.closedAt).not.toBeNull()
  }
})

it('runs two self-tests for the same Agent concurrently with isolated sessions', async () => {
  const { target } = await setupTestDatabase('agent_self_test_concurrent')
  const client = daemonClient()
  const relayedSessions = new Set<number>()
  let releaseRelays = () => {}
  const relayGate = new Promise<void>((resolve) => {
    releaseRelays = resolve
  })
  const releaseTimeout = setTimeout(releaseRelays, 100)
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      relayedSessions.add(sessionId)
      if (relayedSessions.size === 2) releaseRelays()
      await relayGate
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendRealtimeTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
    },
  )
  const deps = { db: target.database, daemonClient: client, statusProjector: {} }
  const results = await Promise.allSettled([
    runAgentSelfTest({ requestId: 'r1', deps } as unknown as HandlerCtx, 1, 3_000, relay),
    runAgentSelfTest({ requestId: 'r2', deps } as unknown as HandlerCtx, 1, 3_000, relay),
  ])
  clearTimeout(releaseTimeout)

  expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
  const fulfilled = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  )
  expect(new Set(fulfilled.map((result) => result.taskId))).toHaveLength(2)
  expect(new Set(fulfilled.map((result) => result.sessionId))).toHaveLength(2)
  expect(relayedSessions).toEqual(new Set(fulfilled.map((result) => result.sessionId)))
  expect(await hiddenTaskCount(target)).toEqual({ count: 2 })
  const tasks = await selfTestTasks(target)
  expect(tasks).toHaveLength(2)
  for (const task of tasks) {
    expect(task.status).toBe('closed')
    expect(task.closedAt).not.toBeNull()
  }
})

it.each(['subscription-error', 'early-eof', 'reader-error'] as const)(
  'fails closed and drains relay %s',
  async (failure) => {
    const { target } = await setupTestDatabase(`agent_self_test_relay_${failure}`)
    const client = daemonClient()
    const relay = vi.fn<RelayFn>(
      async (_deps, _sessionId, _lastSeq, requestId, _controller, sendFrame) => {
        if (failure === 'reader-error') throw new Error('invalid SSE sequence')
        await sendFrame({
          type: 'subscribe-response',
          requestId,
          ok: failure !== 'subscription-error',
          ...(failure === 'subscription-error'
            ? { error: { code: 'MessageStoreNotFound', message: 'Message store not found' } }
            : { result: { status: 'idle' } }),
        })
      },
    )
    await expect(runAgentSelfTest(contextFor(target, client), 1, 100, relay)).rejects.toMatchObject(
      {
        code: 'OutcomeUnknown',
      },
    )
    expect(client.transient).not.toHaveBeenCalled()
    expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
    await expectSelfTestTaskClosed(target)
    if (failure === 'subscription-error') expect(client.eventsAvailable).not.toHaveBeenCalled()
  },
)

it('closes the self-test Task when Runtime preparation is unknown', async () => {
  const { target } = await setupTestDatabase('agent_self_test_prepare_unknown')
  const client = daemonClient()
  client.ensure.mockImplementation(async () => {
    throw new Error('ensure unknown')
  })
  const relay = vi.fn<RelayFn>(async () => undefined)
  await expect(runAgentSelfTest(contextFor(target, client), 1, 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(client.transient).not.toHaveBeenCalled()
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  await expectSelfTestTaskClosed(target)
})

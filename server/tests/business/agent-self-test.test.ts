import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runAgentSelfTest } from '../../src/agent-self-test.js'
import { tasks } from '../../src/db/schema.js'
import { DaemonClientError } from '../../src/daemon-client.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

const SELF_TEST_REPLY = '收到'
const DEAD_CODE = 'RUNTIME_WORKER_START_FAILED'
const RUNTIME_MESSAGE =
  'DeepSeek Harness is unavailable: dsh is not installed or could not be started'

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
    INSERT INTO "computers"
      ("id", "name", "daemonEndpoint", "computerToken", "createdAt", "updatedAt")
    VALUES (1, 'C', 'http://daemon', '1.${Buffer.alloc(32, 0x71).toString('base64url')}', 1, 1);
    INSERT INTO "agents"
      ("id", "computerId", "memoryPoolId", "name", "description", "providerId", "runtimeType",
       "builtinModel", "order", "createdAt", "updatedAt")
    VALUES (1, 1, 1, 'A', '', NULL, 'claude', '', NULL, 1, 1);
  `)
  await target.syncIdentities()
  return { target, database: target.database }
}

async function systemTestRepoId(target: OpenTestDatabase): Promise<number> {
  const row = await target.one<{ id: number }>(
    `SELECT "id" FROM "repos" WHERE "repoType" = 'systemTest'`,
  )
  if (!row) throw new Error('system test repo missing')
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
  const [otherTask] = await target.database.orm
    .insert(tasks)
    .values({
      repoId: await systemTestRepoId(target),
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
      type: 'turn-ended',
      sessionId,
      seq,
      data: { type: 'turn-ended', outcome: 'completed' },
    },
  })
}

function sendControlFactTerminal(
  sendFrame: SendFrame,
  sessionId: number,
  seq: number,
  data: Record<string, unknown>,
) {
  return sendFrame({
    type: 'session-event',
    event: {
      type: 'session-terminal',
      sessionId,
      seq,
      data: { type: 'session-terminal', ...data },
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
    ensure: vi.fn(async () => ({ status: 'accepted', lastStatus: 'preparing' })),
    eventsAvailable: vi.fn(async (_endpoint: string, _token: string, _sessionId: number) => ({
      status: 'accepted',
    })),
    status: vi.fn(async (_endpoint: string, _token: string, sessionIds: number[]) => ({
      sessions: [{ sessionId: sessionIds[0], lastStatus: 'idle' }],
    })),
    stop: vi.fn(
      async (
        _endpoint: string,
        _token: string,
        _request: { sessionId: number; reason: string },
      ) => ({ status: 'already_stopped' }),
    ),
    transient: vi.fn(
      async (
        _endpoint: string,
        _token: string,
        _action: string,
        _body: { taskId: number },
        _schema: unknown,
        _requestId: string,
        _signal: unknown,
        _timeoutMs: number,
      ) => ({ status: 'cleaned' }),
    ),
    messages: vi.fn(
      async (_endpoint: string, _token: string, _sessionId: number, _afterSeq: number) => ({
        events: [] as unknown[],
        nextCursor: 0,
        hasMore: false,
      }),
    ),
  }
}

type DaemonClientMock = ReturnType<typeof daemonClient>

function contextFor(target: OpenTestDatabase, client: DaemonClientMock) {
  return {
    requestId: 'r',
    deps: { db: target.database, daemonClient: client, statusProjector: {} },
  } as unknown as HandlerCtx
}

async function hiddenTaskCount(target: OpenTestDatabase) {
  return target.one<{ count: number }>(
    `SELECT count(*)::int AS count FROM "tasks" WHERE "repoId" = $1`,
    [await systemTestRepoId(target)],
  )
}

/** Subscribe, then report a closed terminal, completed turn and `收到` comment over normal EOF. */
function successfulRelay(target: OpenTestDatabase): RelayFn {
  return async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
    await sendSubscribe(sendFrame, requestId)
    await sendTurnEnded(sendFrame, sessionId, 1)
    await insertSelfTestComment(target, sessionId)
    await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    await projectEnded(target, sessionId)
  }
}

function deadRelay(): RelayFn {
  return async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
    await sendSubscribe(sendFrame, requestId)
    await sendControlFactTerminal(sendFrame, sessionId, 1, {
      reason: 'dead',
      code: DEAD_CODE,
      message: RUNTIME_MESSAGE,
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
    daemonCleaned: true,
    hiddenRecordsDeleted: true,
  })
  expect(client.stop).toHaveBeenCalledTimes(1)
  expect(client.transient).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 0 })
})

it('returns the Runtime failure message unchanged for a dead terminal over normal EOF', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_eof')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      message: `Agent self-test failed: ${RUNTIME_MESSAGE}`,
      data: { runtimeError: { code: DEAD_CODE, message: RUNTIME_MESSAGE } },
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
  expect(client.transient).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 0 })
})

it('keeps a Runtime message with punctuation and Chinese intact', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_message')
  const client = daemonClient()
  const message = '启动失败：dsh 不存在（exit 127）；请检查登录 PATH'
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendControlFactTerminal(sendFrame, sessionId, 1, {
        reason: 'dead',
        code: 'RUNTIME_WORKER_START_FAILED',
        message,
      })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'RuntimeUnavailable',
      message: `Agent self-test failed: ${message}`,
      data: { runtimeError: { code: 'RUNTIME_WORKER_START_FAILED', message } },
    },
  )
})

it.each([
  ['unknown reason', { reason: 'stalled' }],
  ['dead without code or message', { reason: 'dead' }],
] as const)('fails closed for a terminal with %s', async (label, data) => {
  const { target } = await setupTestDatabase(
    `agent_self_test_unknown_${label.replaceAll(' ', '_')}`,
  )
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendControlFactTerminal(sendFrame, sessionId, 1, { reason: 'dead', ...data })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test terminal outcome is unknown',
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
})

it('keeps an unknown terminal final when a valid closed frame follows', async () => {
  const { target } = await setupTestDatabase('agent_self_test_unknown_final')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendControlFactTerminal(sendFrame, sessionId, 1, { reason: 'dead' })
      await sendTurnEnded(sendFrame, sessionId, 2)
      await insertSelfTestComment(target, sessionId)
      await sendControlFactTerminal(sendFrame, sessionId, 3, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test terminal outcome is unknown',
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
})

it('ignores a malformed terminal duplicate after a valid closed terminal', async () => {
  const { target } = await setupTestDatabase('agent_self_test_unknown_after_valid')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
      await sendControlFactTerminal(sendFrame, sessionId, 3, { reason: 'stalled' })
    },
  )
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result.ok).toBe(true)
})

it('accepts a self-test reply that only contains the expected text', async () => {
  const { target } = await setupTestDatabase('agent_self_test_reply_contains')
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId, 1, '已收到，自检完成')
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test comment is missing',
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test comment is missing',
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test comment is missing',
    },
  )
})

it('reads the persisted dead terminal when preparation already failed', async () => {
  const { target } = await setupTestDatabase('agent_self_test_dead_prep')
  const client = daemonClient()
  client.status.mockImplementation(async (_endpoint, _token, sessionIds) => ({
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, {
        reason: 'dead',
        code: DEAD_CODE,
        message: RUNTIME_MESSAGE,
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

it.each(['session-terminal', 'SessionTerminated'] as const)(
  'classifies the %s wire form for both closed and dead terminals',
  async (wire) => {
    const send = wire === 'session-terminal' ? sendControlFactTerminal : sendRealtimeTerminal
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
        await send(
          sendFrame,
          sessionId,
          1,
          wire === 'session-terminal'
            ? { reason: 'dead', code: DEAD_CODE, message: RUNTIME_MESSAGE }
            : { reason: 'dead', error: { code: DEAD_CODE, message: RUNTIME_MESSAGE } },
        )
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
  ['comment is missing', false, true],
  ['turn completion is missing', true, false],
  ['comment and turn completion are missing', false, false],
] as const)(
  'reports %s when a closed Session ends by EOF',
  async (expected, withComment, withTurn) => {
    const { target } = await setupTestDatabase(
      `agent_self_test_missing_${expected.replaceAll(' ', '_')}`,
    )
    const client = daemonClient()
    const relay = vi.fn<RelayFn>(
      async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
        await sendSubscribe(sendFrame, requestId)
        if (withTurn) await sendTurnEnded(sendFrame, sessionId, 1)
        if (withComment) await insertSelfTestComment(target, sessionId)
        await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      },
    )
    await expect(
      runAgentSelfTest(contextFor(target, client), 1, 2_000, relay),
    ).rejects.toMatchObject({
      code: 'OutcomeUnknown',
      message: `Agent self-test ${expected}`,
    })
  },
)

it('skips eventsAvailable when catch-up already delivered the terminal', async () => {
  const { target } = await setupTestDatabase('agent_self_test_skip_events_available')
  const client = daemonClient()
  client.status.mockImplementation(async (_endpoint, _token, sessionIds) => ({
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
      mayFail.resolve()
    },
  )
  const result = await runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)
  expect(result).toMatchObject({ ok: true, terminalClosed: true, statusAcked: true })
})

it('does not tolerate a non-SessionNotFound eventsAvailable failure even with a merged terminal', async () => {
  const { target } = await setupTestDatabase('agent_self_test_events_available_offline')
  const entered = deferred()
  const mayFail = deferred()
  const client = daemonClient()
  client.eventsAvailable.mockImplementation(async () => {
    entered.resolve()
    await mayFail.promise
    throw new DaemonClientError('ComputerOffline', 'Daemon is unreachable')
  })
  const relay = vi.fn<RelayFn>(
    async (_deps, sessionId, _lastSeq, requestId, _controller, sendFrame) => {
      await sendSubscribe(sendFrame, requestId)
      await entered.promise
      await sendTurnEnded(sendFrame, sessionId, 1)
      await insertSelfTestComment(target, sessionId)
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      mayFail.resolve()
    },
  )
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test outcome is unknown',
    },
  )
  expect(client.stop).not.toHaveBeenCalled()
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
      await projectEnded(target, sessionId)
      mayFail.resolve()
      // Let the failure handler seal the snapshot before the contradictory frame arrives.
      await new Promise<void>((resolve) => setImmediate(resolve))
      await sendControlFactTerminal(sendFrame, sessionId, 3, {
        reason: 'dead',
        code: DEAD_CODE,
        message: RUNTIME_MESSAGE,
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
      message: 'Agent self-test relay ended early',
    },
  )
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
  client.messages.mockImplementation(async (_endpoint, _token, sessionId) => ({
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
    daemonCleaned: true,
    hiddenRecordsDeleted: true,
  })
  expect(client.messages).toHaveBeenCalledTimes(1)
})

it('preserves unknown hidden records without blocking a later independent self-test', async () => {
  const { target } = await setupTestDatabase('agent_self_test_unknown')
  const client = daemonClient()
  client.transient.mockImplementation(async () => {
    throw new Error('response dropped')
  })
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test cleanup outcome is unknown',
    },
  )
  expect(client.transient).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
  const retained = await target.one<{ taskId: number; sessionId: number }>(
    `SELECT "tasks"."id" AS "taskId", "sessions"."id" AS "sessionId"
     FROM "tasks"
     JOIN "sessions" ON "sessions"."taskId" = "tasks"."id"
     WHERE "tasks"."repoId" = $1`,
    [await systemTestRepoId(target)],
  )
  if (!retained) throw new Error('retained self-test records missing')

  const successfulClient = daemonClient()
  const successfulRelayRun = vi.fn<RelayFn>(successfulRelay(target))
  const result = await runAgentSelfTest(
    contextFor(target, successfulClient),
    1,
    2_000,
    successfulRelayRun,
  )
  expect(result.taskId).not.toBe(retained.taskId)
  expect(await target.one(`SELECT "id" FROM "tasks" WHERE "id" = $1`, [retained.taskId])).toEqual({
    id: retained.taskId,
  })
})

it('maps a failed hard-delete after cleanup to OutcomeUnknown', async () => {
  const { target } = await setupTestDatabase('agent_self_test_delete_failure')
  await target.client.query(`
    CREATE FUNCTION deny_task_event_delete() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'delete denied for test';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER deny_task_event_delete
      BEFORE DELETE ON "taskEvents"
      FOR EACH ROW EXECUTE FUNCTION deny_task_event_delete();
  `)
  const client = daemonClient()
  const relay = vi.fn<RelayFn>(deadRelay())
  await expect(runAgentSelfTest(contextFor(target, client), 1, 2_000, relay)).rejects.toMatchObject(
    {
      code: 'OutcomeUnknown',
      message: 'Agent self-test cleanup outcome is unknown',
    },
  )
  expect(client.transient).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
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
      await sendControlFactTerminal(sendFrame, sessionId, 2, { reason: 'closed' })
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
  expect(await hiddenTaskCount(target)).toEqual({ count: 0 })
})

it.each(['subscription-error', 'early-eof', 'reader-error'] as const)(
  'fails closed and drains relay %s without cleanup replay',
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
    expect(client.transient).toHaveBeenCalledTimes(1)
    if (failure === 'subscription-error') expect(client.eventsAvailable).not.toHaveBeenCalled()
  },
)

it('does not retry a timed out cleanup mutation and preserves unknown state', async () => {
  const { target } = await setupTestDatabase('agent_self_test_cleanup_timeout')
  const client = daemonClient()
  client.ensure.mockImplementation(async () => {
    throw new Error('ensure unknown')
  })
  client.transient.mockImplementation(async () => {
    throw new DOMException('timed out', 'TimeoutError')
  })
  const relay = vi.fn<RelayFn>(async () => undefined)
  await expect(runAgentSelfTest(contextFor(target, client), 1, 100, relay)).rejects.toMatchObject({
    code: 'OutcomeUnknown',
  })
  expect(client.transient).toHaveBeenCalledTimes(1)
  expect(await hiddenTaskCount(target)).toEqual({ count: 1 })
})

import { expect, it, vi } from 'vitest'
import type { AcceptanceCaseRecord, AcceptanceRunRecord } from '../../src/acceptance-contract.js'
import { AcceptanceProductError } from '../../src/acceptance-product-client.js'
import { AcceptanceRuntimeScenarioExecutor } from '../../src/acceptance-runtime-scenario-executor.js'

const target = {
  computerId: 3,
  runtimeType: 'claude' as const,
  model: { kind: 'builtin' as const, modelId: 'sonnet' },
}
function run(): AcceptanceRunRecord {
  return {
    id: 7,
    profile: 'quick',
    rounds: 1,
    targets: [target],
    status: 'running',
    environment: { serverBuildId: null, computers: [] },
    ownedResources: { agentIds: [], tasks: [], sessionIds: [], workfileIds: [] },
    summary: { total: 0, passed: 0, failed: 0, formalEligible: false },
    cleanup: { failureCount: 0, lastFailure: null, confirmedAt: null },
    error: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    cancelRequestedAt: null,
    cleanupStartedAt: null,
    completedAt: null,
    detailPrunedAt: null,
  }
}
function acceptanceCase(scenario: AcceptanceCaseRecord['scenario']): AcceptanceCaseRecord {
  return {
    id: 9,
    runId: 7,
    scope: 'target',
    scenario,
    status: 'running',
    targetIndex: 0,
    round: 1,
    computerId: null,
    representativeTargetIndex: null,
    prompt: 'scenario prompt',
    evidence: null,
    error: null,
    taskId: null,
    sessionId: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: 1,
    completedAt: null,
  }
}

function harness(scenario: AcceptanceCaseRecord['scenario']) {
  const operations: string[] = []
  const taskEvents: Array<Record<string, unknown>> = []
  const sessionEvents: Array<Record<string, unknown>> = []
  let subscriber: ((event: unknown) => void) | null = null
  let nextSessionSeq = 1
  let closeIssued = false
  let postCloseStatusReads = 0
  const emit = (event: Record<string, unknown>) => {
    sessionEvents.push(event)
    subscriber?.(event)
  }
  const completed = () =>
    emit({
      sessionId: 22,
      seq: nextSessionSeq++,
      type: 'turn-ended',
      data: { type: 'turn-ended', outcome: 'completed' },
    })
  const client = {
    subscribeSession: vi.fn(async (input: { lastSeq: number; onEvent(event: unknown): void }) => {
      operations.push(`subscribe:${input.lastSeq}`)
      subscriber = input.onEvent
      for (const event of sessionEvents) {
        if (Number(event.seq) > input.lastSeq) input.onEvent(event)
      }
      return { close: vi.fn(async () => undefined) }
    }),
    comment: vi.fn(async (_taskId: number, content: string) => {
      operations.push('comment')
      if (scenario === 'follow-up-and-tool' && content.includes('Workfile')) {
        taskEvents.push({
          id: taskEvents.length + 1,
          authorId: 11,
          authorType: 'agent',
          content: '[proof](mention://workfile/3/44.txt)',
        })
      } else if (scenario === 'interrupt-and-continue' && content.includes('中断已结束')) {
        taskEvents.push({
          id: taskEvents.length + 1,
          authorId: 11,
          authorType: 'agent',
          content: 'nonce-recovered',
        })
      } else {
        const suffix =
          scenario === 'follow-up-and-tool'
            ? '-ready'
            : scenario === 'interrupt-and-continue'
              ? '-started'
              : ''
        taskEvents.push({
          id: taskEvents.length + 1,
          authorId: 11,
          authorType: 'agent',
          content: `nonce${suffix}`,
        })
      }
      if (!(scenario === 'interrupt-and-continue' && content === 'scenario prompt')) completed()
      return {}
    }),
    taskEvents: vi.fn(async () => ({ items: taskEvents })),
    sessionStatus: vi.fn(async () => {
      if (closeIssued) {
        postCloseStatusReads += 1
        if (postCloseStatusReads >= 2) {
          operations.push('status:ended')
          return {
            sessionId: 22,
            runtimePresent: false,
            lastStatus: 'ended',
            checkpoint: {
              runtimeType: 'claude',
              runtimeSessionId: 'runtime-1',
              lastConsumedEventId: 5,
              taskId: 33,
              agentId: 11,
            },
          }
        }
      }
      operations.push('status:idle')
      return {
        sessionId: 22,
        runtimePresent: true,
        lastStatus: 'idle',
        workdir: '/work',
        checkpoint: {
          runtimeType: 'claude',
          runtimeSessionId: 'runtime-1',
          lastConsumedEventId: 5,
          taskId: 33,
          agentId: 11,
        },
      }
    }),
    interrupt: vi.fn(async () => {
      emit({
        sessionId: 22,
        seq: nextSessionSeq++,
        type: 'SDKMessage',
        data: { type: 'result', terminal_reason: 'aborted_streaming' },
      })
      emit({
        sessionId: 22,
        seq: nextSessionSeq++,
        type: 'turn-ended',
        data: { type: 'turn-ended', outcome: 'completed' },
      })
      return { interrupted: true }
    }),
    close: vi.fn(async () => {
      closeIssued = true
      emit({
        sessionId: 22,
        seq: nextSessionSeq++,
        type: 'session-terminal',
        data: { type: 'session-terminal', reason: 'closed' },
      })
      return {}
    }),
    readWorkfile: vi.fn(async () => 'nonce-workfile'),
  }
  const fixtures = {
    createCaseFixture: vi.fn(async () => ({
      agentId: 11,
      taskId: 33,
      sessionId: 22,
      computerId: 3,
    })),
    recordWorkfile: vi.fn(async () => 'recorded' as const),
    cleanupFixture: vi.fn(async () => {
      operations.push('cleanup')
      return 'deleted' as const
    }),
    cleanupRun: vi.fn(async () => undefined),
  }
  return { client, fixtures, operations }
}

async function execute(scenario: AcceptanceCaseRecord['scenario']) {
  const { client, fixtures, operations } = harness(scenario)
  const executor = new AcceptanceRuntimeScenarioExecutor(fixtures, client, {
    now: () => 100,
    requestId: () => 'request-1',
    pollMs: 0,
    timeoutMs: 100,
  })
  const evidence = await executor.run({
    run: run(),
    acceptanceCase: acceptanceCase(scenario),
    target,
    nonce: 'nonce',
    signal: new AbortController().signal,
  })
  return { evidence, client, fixtures, operations }
}

it('starts through public comment before subscribing and replays the completed turn', async () => {
  const { evidence, fixtures, operations } = await execute('kickoff')

  expect(evidence).toMatchObject({
    agentComment: 'nonce',
    turnOutcome: 'completed',
    runtimeSessionId: 'runtime-1',
  })
  expect(operations.slice(0, 2)).toEqual(['comment', 'subscribe:0'])
  expect(fixtures.cleanupFixture).toHaveBeenCalledOnce()
})

it('retries the initial subscription while the Daemon is still creating the Message Store', async () => {
  const { client, fixtures, operations } = harness('kickoff')
  client.subscribeSession.mockRejectedValueOnce(
    new AcceptanceProductError('MessageStoreNotFound', 'Message Store is not ready'),
  )
  const executor = new AcceptanceRuntimeScenarioExecutor(fixtures, client, {
    now: () => 100,
    requestId: () => 'request-1',
    pollMs: 0,
    timeoutMs: 100,
  })

  await expect(
    executor.run({
      run: run(),
      acceptanceCase: acceptanceCase('kickoff'),
      target,
      nonce: 'nonce',
      signal: new AbortController().signal,
    }),
  ).resolves.toMatchObject({ runtimeSessionId: 'runtime-1' })
  expect(client.subscribeSession).toHaveBeenCalledTimes(2)
  expect(operations[0]).toBe('comment')
})

it('reads the second-turn Workfile through the public binary path and records its ledger ID', async () => {
  const { evidence, client, fixtures } = await execute('follow-up-and-tool')

  expect(client.comment).toHaveBeenCalledTimes(2)
  expect(client.readWorkfile).toHaveBeenCalledWith('mention://workfile/3/44.txt', expect.anything())
  expect(fixtures.recordWorkfile).toHaveBeenCalledWith(
    expect.objectContaining({ runId: 7, taskId: 33, workfileId: 44 }),
  )
  expect(evidence).toMatchObject({ workfileId: 44, workfileContent: 'nonce-workfile' })
})

it('observes interruption before issuing and completing a recovery turn', async () => {
  const { evidence, client } = await execute('interrupt-and-continue')

  expect(client.interrupt).toHaveBeenCalledWith(22, expect.anything())
  expect(client.comment).toHaveBeenCalledTimes(2)
  expect(evidence).toMatchObject({ interrupted: true, recoveryComment: 'nonce-recovered' })
})

it('waits for canonical ended state after the WS terminal before owned cleanup', async () => {
  const { client, fixtures, operations } = await execute('close-and-cleanup')

  expect(client.close).toHaveBeenCalledWith(22, expect.anything())
  const endedIndex = operations.indexOf('status:ended')
  expect(endedIndex).toBeGreaterThanOrEqual(0)
  expect(endedIndex).toBeLessThan(operations.indexOf('cleanup'))
  expect(fixtures.cleanupFixture).toHaveBeenCalledOnce()
})

it('still subscribes and cleans the owned fixture when the public comment fails', async () => {
  const { client, fixtures } = harness('kickoff')
  client.comment.mockRejectedValueOnce(new Error('comment failed'))
  const executor = new AcceptanceRuntimeScenarioExecutor(fixtures, client, {
    now: () => 100,
    requestId: () => 'request-1',
    pollMs: 0,
    timeoutMs: 100,
  })

  await expect(
    executor.run({
      run: run(),
      acceptanceCase: acceptanceCase('kickoff'),
      target,
      nonce: 'nonce',
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('comment failed')
  expect(client.subscribeSession).toHaveBeenCalledOnce()
  expect(fixtures.cleanupFixture).toHaveBeenCalledOnce()
})

import assert from 'node:assert/strict'
import test from 'node:test'
import * as scenarioSupport from '../verifier/scenario-support.mjs'

const { waitForSession, waitForSessionEvent } = scenarioSupport

test('accepts both canonical interrupted Runtime terminal reasons', () => {
  for (const terminalReason of ['aborted_streaming', 'aborted_tools']) {
    assert.equal(
      scenarioSupport.abortedResult({
        type: 'SDKMessage',
        data: { type: 'result', terminal_reason: terminalReason },
      }),
      true,
    )
  }
})

test('requires the durable interrupted fact on the interrupted turn end', () => {
  assert.equal(
    scenarioSupport.interruptedTurn({
      type: 'TurnEnded',
      data: { outcome: 'completed', interrupted: true },
    }),
    true,
  )
  assert.equal(
    scenarioSupport.interruptedTurn({ type: 'TurnEnded', data: { outcome: 'completed' } }),
    false,
  )
  assert.equal(
    scenarioSupport.interruptedTurn({
      type: 'TurnEnded',
      data: { outcome: 'turn-error', interrupted: true },
    }),
    false,
  )
})

test('accepts an agent reaction as a reply', async () => {
  const state = { taskId: 1, lastEventId: 0 }
  const context = {
    agentId: 7,
    client: {
      taskEvents: async () => ({
        items: [{ id: 3, type: 'reaction', authorType: 'agent', authorId: 7, content: '4378' }],
      }),
    },
  }
  const event = await scenarioSupport.waitForAgentComment(
    context,
    state,
    (content) => content.includes('4378'),
    'kickoff comment',
  )
  assert.equal(event.type, 'reaction')
  assert.equal(event.content, '4378')
  assert.equal(state.lastEventId, 3)
})

test('reports the agent replies it saw when a reply deadline expires', async () => {
  const state = { taskId: 1, lastEventId: 0 }
  const context = {
    agentId: 7,
    client: {
      taskEvents: async () => ({
        items: [
          { id: 4, type: 'comment', authorType: 'agent', authorId: 7, content: 'ack' },
          { id: 5, type: 'reaction', authorType: 'agent', authorId: 7, content: '👍' },
        ],
      }),
    },
  }
  await assert.rejects(
    scenarioSupport.waitForAgentComment(
      context,
      state,
      (content) => content.includes('9999'),
      'kickoff comment',
      { timeoutMs: 10, intervalMs: 1 },
    ),
    /saw agent replies: comment\(ack\), reaction\(👍\)/u,
  )
})

test('matches a validation marker as a complete comment line', () => {
  assert.equal(typeof scenarioSupport.hasMarkerLine, 'function')
  assert.equal(scenarioSupport.hasMarkerLine('STARTED 1234', 'STARTED 1234'), true)
  assert.equal(
    scenarioSupport.hasMarkerLine('Starting now\nSTARTED 1234\nWork continues', 'STARTED 1234'),
    true,
  )
  assert.equal(scenarioSupport.hasMarkerLine('prefix STARTED 1234 suffix', 'STARTED 1234'), false)
})

test('waits through Message Store creation and preparing status until Runtime is ready', async () => {
  const statusReads = []
  const statusResults = [
    Object.assign(new Error('MessageStoreNotFound: Message Store not found: 9'), {
      code: 'MessageStoreNotFound',
    }),
    { sessionId: 9, runtimePresent: false, lastStatus: 'preparing', checkpoint: null },
    {
      sessionId: 9,
      runtimePresent: true,
      lastStatus: 'idle',
      checkpoint: {
        taskId: 3,
        agentId: 4,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-9',
      },
    },
  ]
  const context = {
    agentId: 4,
    runtimeType: 'claude',
    client: {
      sessions: async () => ({ items: [{ id: 9 }] }),
      sessionStatus: async (sessionId) => {
        statusReads.push(sessionId)
        const result = statusResults.shift()
        if (result instanceof Error) throw result
        return result
      },
    },
  }
  const state = { taskId: 3 }

  const session = await waitForSession(context, state, { intervalMs: 1 })

  assert.deepEqual(session, { id: 9 })
  assert.equal(state.sessionId, 9)
  assert.deepEqual(statusReads, [9, 9, 9])
})

test('does not hide a non-readiness session/status failure', async () => {
  const context = {
    agentId: 4,
    runtimeType: 'claude',
    client: {
      sessions: async () => ({ items: [{ id: 9 }] }),
      sessionStatus: async () => {
        throw Object.assign(new Error('ComputerOffline: target disappeared'), {
          code: 'ComputerOffline',
        })
      },
    },
  }

  await assert.rejects(
    waitForSession(context, { taskId: 3 }, { intervalMs: 1 }),
    /ComputerOffline/,
  )
})

test('waits for a Session event only after the supplied observer frame cursor', async () => {
  const event = { sessionId: 9, seq: 12, type: 'TurnEnded', data: { outcome: 'completed' } }
  const observer = {
    frames: [],
    waitFor: async (predicate, options) => {
      assert.equal(options.fromIndex, 7)
      const frame = { type: 'session-event', event }
      assert.equal(predicate(frame), true)
      observer.frames.push(frame)
      return frame
    },
  }

  assert.equal(
    await waitForSessionEvent(observer, 9, () => true, 'turn', { fromIndex: 7 }),
    event,
  )
})

test('does not leak the scenario name into the acceptance task title', async () => {
  const created = []
  const context = {
    repoId: 7,
    client: {
      createTask: async (params) => {
        created.push(params)
        return { id: 42 }
      },
    },
  }

  const state = await scenarioSupport.createCaseTask(context)

  assert.equal(state.taskId, 42)
  assert.equal(created.length, 1)
  assert.equal(created[0].title, 'Runtime standard test')
  // 场景名会诱导 Agent 按场景语义行动（任务 44123 的 "interrupt-and-continue"），不得进入任务标题。
  assert.equal(created[0].title.includes('interrupt-and-continue'), false)
  assert.equal(created[0].title.includes('kickoff'), false)
})

test('returns the frame index for a matched Session event', async () => {
  const first = { type: 'session-event', event: { sessionId: 9, seq: 1, type: 'TurnStarted' } }
  const target = { type: 'session-event', event: { sessionId: 9, seq: 2, type: 'TurnEnded' } }
  const observer = {
    frames: [first, target],
    waitFor: async (predicate) => {
      assert.equal(predicate(first), false)
      assert.equal(predicate(target), true)
      return target
    },
  }
  const result = await scenarioSupport.waitForSessionEventFrame(
    observer,
    9,
    (event) => event.type === 'TurnEnded',
    'turn',
  )
  assert.equal(result.index, 1)
  assert.equal(result.event, target.event)
})

test('allows the aborted tool flush after the interrupted boundary but rejects late turn output', () => {
  const boundary = {
    type: 'session-event',
    event: { sessionId: 9, seq: 5, type: 'TurnEnded', data: { interrupted: true } },
  }
  const abortedToolUse = {
    type: 'session-event',
    event: {
      sessionId: 9,
      seq: 6,
      type: 'SDKMessage',
      data: {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't1', name: 'bash' }] },
      },
    },
  }
  const abortedToolResult = {
    type: 'session-event',
    event: {
      sessionId: 9,
      seq: 7,
      type: 'SDKMessage',
      data: {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'User aborted the command' },
          ],
        },
      },
    },
  }
  assert.doesNotThrow(() =>
    scenarioSupport.assertNoLateTurnOutput(
      { frames: [boundary, abortedToolUse, abortedToolResult] },
      9,
      0,
    ),
  )

  const lateText = {
    type: 'session-event',
    event: {
      sessionId: 9,
      seq: 8,
      type: 'SDKMessage',
      data: { type: 'assistant', message: { content: [{ type: 'text', text: 'still working' }] } },
    },
  }
  assert.throws(
    () => scenarioSupport.assertNoLateTurnOutput({ frames: [boundary, lateText] }, 9, 0),
    /late turn output/u,
  )
  const secondTurnEnded = {
    type: 'session-event',
    event: { sessionId: 9, seq: 9, type: 'TurnEnded', data: { outcome: 'completed' } },
  }
  assert.throws(
    () => scenarioSupport.assertNoLateTurnOutput({ frames: [boundary, secondTurnEnded] }, 9, 0),
    /late turn output/u,
  )
  const otherSession = {
    frames: [{ type: 'session-event', event: { sessionId: 8, seq: 6, type: 'TurnEnded' } }],
  }
  assert.doesNotThrow(() => scenarioSupport.assertNoLateTurnOutput(otherSession, 9, 0))
})

test('waits for a bounded quiet window once the session stops producing frames', async () => {
  const observer = { frames: [] }
  const started = Date.now()
  const result = await scenarioSupport.waitForSessionQuiet(observer, 9, {
    quietMs: 30,
    timeoutMs: 500,
    pollMs: 5,
  })
  assert.ok(Date.now() - started >= 30)
  assert.deepEqual(result, { frames: 0 })
})

test('does not report quiet while the session keeps producing frames', async () => {
  const observer = { frames: [] }
  // 静默窗口从调用时刻起算：事件循环被压住时首帧可能晚于 quietMs 才到，此时还没开始产帧，
  // 等待会合法地返回 {frames: 0} 而误判。等帧真的产生后再进入等待；等两帧是因为断言把
  // index 0 当作界，界之后要有帧可判。
  let framesStarted
  const started = new Promise((resolve) => {
    framesStarted = resolve
  })
  const timer = setInterval(() => {
    observer.frames.push({
      type: 'session-event',
      event: {
        sessionId: 9,
        seq: observer.frames.length + 1,
        type: 'SDKMessage',
        data: { type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } },
      },
    })
    if (observer.frames.length >= 2) framesStarted()
  }, 10)
  try {
    await started
    const result = await scenarioSupport.waitForSessionQuiet(observer, 9, {
      quietMs: 40,
      timeoutMs: 120,
      pollMs: 5,
    })
    assert.ok(result.frames > 0)
    assert.throws(
      () => scenarioSupport.assertNoLateTurnOutput(observer, 9, 0),
      /late turn output/u,
    )
  } finally {
    clearInterval(timer)
  }
})

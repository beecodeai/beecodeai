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

test('matches the real Pi sleep tool use and its aborted result', () => {
  const toolUse = (command) => ({
    type: 'SDKMessage',
    data: {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 'sleep-1', name: 'bash', input: { command } }],
      },
    },
  })
  const toolResult = {
    type: 'SDKMessage',
    data: {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'sleep-1',
            content: 'Command aborted',
            is_error: true,
          },
        ],
      },
    },
  }

  assert.equal(scenarioSupport.bashSleep30ToolUseId(toolUse('sleep 30')), 'sleep-1')
  assert.equal(
    scenarioSupport.bashSleep30ToolUseId(toolUse('sleep 30 && echo "done"')),
    'sleep-1',
  )
  assert.equal(scenarioSupport.bashSleep30ToolUseId(toolUse('echo sleep 30')), null)
  assert.equal(scenarioSupport.bashSleep30ToolUseId(toolUse('sleep 300')), null)
  assert.equal(scenarioSupport.isAbortedToolResult(toolResult, 'sleep-1'), true)
  assert.equal(scenarioSupport.isAbortedToolResult(toolResult, 'other'), false)
})

test('matches Pi interrupted turn facts and delivered continuation prompts', () => {
  assert.equal(
    scenarioSupport.interruptedTurn({
      type: 'turn-ended',
      data: { outcome: 'completed', interrupted: true },
    }),
    true,
  )
  assert.equal(
    scenarioSupport.isUserPromptContaining(
      { type: 'UserPrompt', data: { text: 'context\ncontinue now' } },
      'continue now',
    ),
    true,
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
  const event = { sessionId: 9, seq: 12, type: 'turn-ended', data: { outcome: 'completed' } }
  const observer = {
    waitFor: async (predicate, options) => {
      assert.equal(options.fromIndex, 7)
      const frame = { type: 'session-event', event }
      assert.equal(predicate(frame), true)
      return frame
    },
  }

  assert.equal(
    await waitForSessionEvent(observer, 9, () => true, 'turn', { fromIndex: 7 }),
    event,
  )
})

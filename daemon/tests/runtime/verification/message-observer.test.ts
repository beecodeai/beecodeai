import { describe, expect, it } from 'vitest'
import {
  inspectRuntimeVerificationMessages,
  waitForRuntimeVerificationMessages,
} from '../../../src/runtime/verification/message-observer'
import type { SessionMessage } from '../../../src/session/message-store/types'

function message(
  seq: number,
  kind: 'raw' | 'normalized',
  contentType: SessionMessage['contentType'],
  content: unknown,
): SessionMessage {
  return {
    sessionId: 1,
    runtimeType: 'pi',
    seq,
    kind,
    contentType,
    refSeq: null,
    content,
    createdAt: seq,
  }
}

describe('runtime verification message observer', () => {
  it('projects canonical turn, assistant, tool, interrupt, prompt, and terminal facts', () => {
    const snapshot = inspectRuntimeVerificationMessages([
      message(1, 'normalized', 'user_prompt', { type: 'user', message: { content: 'first' } }),
      message(2, 'normalized', 'sdk_message', {
        type: 'assistant',
        message: {
          id: 'assistant-1',
          content: [
            { type: 'text', text: 'done' },
            { type: 'tool_use', id: 'tool-1', name: 'Shell', input: { command: 'true' } },
          ],
        },
      }),
      message(3, 'normalized', 'sdk_message', {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }],
        },
      }),
      message(4, 'normalized', 'sdk_message', {
        type: 'result',
        subtype: 'success',
        is_error: false,
        terminal_reason: 'aborted_streaming',
      }),
      message(5, 'normalized', 'sdk_message', {
        type: 'result',
        subtype: 'success',
        is_error: false,
        terminal_reason: 'aborted_tools',
      }),
      message(6, 'raw', 'control_fact', { type: 'turn-ended', outcome: 'completed' }),
      message(7, 'raw', 'control_fact', {
        type: 'session-terminal',
        reason: 'dead',
        workerInstanceId: 'worker-1',
      }),
    ])

    expect(snapshot.userPromptCount).toBe(1)
    expect(snapshot.assistantMessages).toEqual([{ id: 'assistant-1', seq: 2, text: 'done' }])
    expect(snapshot.toolUses).toEqual([{ id: 'tool-1', seq: 2 }])
    expect(snapshot.toolResults).toEqual([{ toolUseId: 'tool-1', seq: 3, isError: false }])
    expect(snapshot.interruptedResultSeqs).toEqual([4, 5])
    expect(snapshot.turnEnded).toEqual([{ seq: 6, outcome: 'completed' }])
    expect(snapshot.terminals).toEqual([{ seq: 7, reason: 'dead', workerInstanceId: 'worker-1' }])
    expect(snapshot.invariantViolations).toEqual([])
  })

  it('reports duplicate normalized snapshots for the same assistant message id', () => {
    const snapshot = inspectRuntimeVerificationMessages([
      message(1, 'normalized', 'sdk_message', {
        type: 'assistant',
        message: { id: 'same-id', content: [{ type: 'text', text: 'partial' }] },
      }),
      message(2, 'normalized', 'sdk_message', {
        type: 'assistant',
        message: { id: 'same-id', content: [{ type: 'text', text: 'complete' }] },
      }),
    ])

    expect(snapshot.invariantViolations).toEqual([
      'normalized assistant message id same-id was committed 2 times',
    ])
  })

  it('waits until a freshly read snapshot satisfies the requested condition', async () => {
    let reads = 0
    const snapshot = await waitForRuntimeVerificationMessages({
      read: () => {
        reads++
        return reads < 2
          ? []
          : [message(1, 'raw', 'control_fact', { type: 'turn-ended', outcome: 'completed' })]
      },
      accept: (current) => current.turnEnded.length === 1,
      timeoutMs: 100,
      pollIntervalMs: 1,
      description: 'completed turn',
    })

    expect(reads).toBe(2)
    expect(snapshot.turnEnded).toHaveLength(1)
  })

  it('includes the final snapshot when a wait times out', async () => {
    await expect(
      waitForRuntimeVerificationMessages({
        read: () => [],
        accept: () => false,
        timeoutMs: 1,
        pollIntervalMs: 1,
        description: 'missing turn',
      }),
    ).rejects.toThrow('Timed out waiting for missing turn; final snapshot=')
  })
})

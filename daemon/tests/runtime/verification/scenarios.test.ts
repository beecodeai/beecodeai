import { describe, expect, it, vi } from 'vitest'
import { waitForCompletedToken } from '../../../src/runtime/verification/scenario-support'
import {
  runCloseScenario,
  runInterruptScenario,
  runOpenFirstTurnScenario,
  runResumeScenario,
  runSteerActiveTurnScenario,
  runToolCallScenario,
} from '../../../src/runtime/verification/scenarios'
import { buildMissingRuntimeSessionId } from '../../../src/runtime/verification/scenarios-resume-close'
import { RuntimeWorkerResumeInvalidError } from '../../../src/runtime/worker/worker-protocol'
import type { SessionMessage } from '../../../src/session/message-store/types'

function row(
  seq: number,
  contentType: SessionMessage['contentType'],
  content: unknown,
): SessionMessage {
  return {
    sessionId: 1,
    runtimeType: 'pi',
    seq,
    kind: contentType === 'control_fact' ? 'raw' : 'normalized',
    contentType,
    refSeq: null,
    content,
    createdAt: seq,
  }
}

function assistant(seq: number, token: string): SessionMessage {
  return row(seq, 'sdk_message', {
    type: 'assistant',
    message: { id: `assistant-${seq}`, content: [{ type: 'text', text: token }] },
  })
}

function completed(seq: number): SessionMessage {
  return row(seq, 'control_fact', { type: 'turn-ended', outcome: 'completed' })
}

describe('runtime verification scenarios', () => {
  it('verifies two complete turns for open-first-turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      messages.push(assistant(messages.length + 1, text.includes('1001') ? '1001' : '1002'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'started-turn' as const }
    })

    const evidence = await runOpenFirstTurnScenario({
      session: { prompt, handle: { prompt }, readMessages: () => messages } as never,
      num: 1001,
      timeoutMs: 100,
    })

    expect(prompt).toHaveBeenCalledTimes(2)
    expect(evidence.turnEnded).toBe(2)
    expect(prompt.mock.calls.map(([input]) => input.text)).toEqual([
      'Reply with 1001 only.',
      'Reply with 1002 only.',
    ])
    expect(evidence.assistantTokens).toEqual(['1001', '1002'])
  })

  it('requires a successful canonical tool_use and tool_result pair', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(1, 'user_prompt', { text }))
      messages.push(
        row(2, 'sdk_message', {
          type: 'assistant',
          message: {
            id: 'assistant-tool',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'native-choice', input: {} }],
          },
        }),
        row(3, 'sdk_message', {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
          },
        }),
        assistant(4, '1002'),
        completed(5),
      )
      return { disposition: 'started-turn' as const }
    })

    const evidence = await runToolCallScenario({
      session: { prompt, handle: { prompt }, readMessages: () => messages } as never,
      num: 1002,
      timeoutMs: 100,
    })

    expect(prompt.mock.calls[0][0].text).toContain('./verification-1002.txt')
    expect(prompt.mock.calls[0][0].text).toContain('Read the file back')
    expect(prompt.mock.calls[0][0].text).not.toMatch(/bash|shell|tool name/i)
    expect(evidence.pairs).toEqual([{ toolUseId: 'tool-1', resultSeq: 3 }])
  })

  it('accepts and consumes active-turn input, then keeps the session usable', async () => {
    const messages: SessionMessage[] = []
    let promptIndex = 0
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      promptIndex++
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (promptIndex === 1) {
        messages.push(completed(messages.length + 1))
        return { disposition: 'started-turn' as const }
      }
      if (promptIndex === 2) {
        setTimeout(() => messages.push(completed(messages.length + 1)), 1)
      }
      const token = promptIndex === 2 ? '1003' : '1004'
      messages.push(assistant(messages.length + 1, token))
      messages.push(completed(messages.length + 1))
      return promptIndex === 2
        ? { disposition: 'steered-turn' as const }
        : { disposition: 'started-turn' as const }
    })
    const waitStarted = vi.fn(async () => undefined)

    const evidence = await runSteerActiveTurnScenario({
      session: { prompt, handle: { prompt }, readMessages: () => messages } as never,
      num: 1003,
      timeoutMs: 100,
      waitStarted,
    })

    expect(waitStarted).toHaveBeenCalledOnce()
    expect(evidence.activeInputDisposition).toBe('steered-turn')
    expect(prompt.mock.calls[0][0].text).toBe(
      'Run the command `sleep 30` and wait for it to finish.',
    )
    expect(prompt.mock.calls[1][0].text).toBe('Remember the number 1003. Reply with 1003 only.')
    expect(prompt.mock.calls[2][0].text).toBe(
      'What number did I ask you to remember? Reply with that number plus 1 only.',
    )
    expect(evidence.contextNumberRemembered).toBe(true)
    expect(evidence.userPromptCount).toBe(3)
    expect(evidence.sessionContinued).toBe(true)
  })

  it('fails steer when the model does not answer with the incremented number', async () => {
    const messages: SessionMessage[] = []
    let promptIndex = 0
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      promptIndex++
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (promptIndex === 1) {
        messages.push(completed(messages.length + 1))
        return { disposition: 'started-turn' as const }
      }
      if (promptIndex === 2) {
        messages.push(assistant(messages.length + 1, 'active command finished'))
        messages.push(completed(messages.length + 1))
        return { disposition: 'steered-turn' as const }
      }
      messages.push(assistant(messages.length + 1, 'The session can continue.'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'started-turn' as const }
    })

    await expect(
      runSteerActiveTurnScenario({
        session: { prompt, handle: { prompt }, readMessages: () => messages } as never,
        num: 1003,
        timeoutMs: 10,
        waitStarted: async () => undefined,
      }),
    ).rejects.toThrow('completed turn containing 1004')
  })

  it('interrupts the command processes and proves the Worker still handles a turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text === 'Reply briefly to confirm this session can continue.') {
        messages.push(assistant(messages.length + 1, 'The session can continue.'))
        messages.push(completed(messages.length + 1))
      }
      return { disposition: 'started-turn' as const }
    })
    const interrupt = vi.fn(async () => {
      messages.push(
        row(messages.length + 1, 'sdk_message', {
          type: 'result',
          subtype: 'success',
          is_error: false,
          terminal_reason: 'aborted_streaming',
        }),
        completed(messages.length + 1),
      )
    })
    const waitStopped = vi.fn(async () => true)

    const evidence = await runInterruptScenario({
      session: { prompt, handle: { prompt, interrupt }, readMessages: () => messages } as never,
      num: 1004,
      timeoutMs: 100,
      processObserver: {
        waitForNewDescendants: async () => [20, 21],
        waitStopped,
      },
    })

    expect(interrupt).toHaveBeenCalledOnce()
    expect(prompt.mock.calls[0][0].text).toBe(
      'Run the command `sleep 30` and wait for it to finish.',
    )
    expect(prompt.mock.calls[1][0].text).toBe('Reply briefly to confirm this session can continue.')
    expect(waitStopped).toHaveBeenCalledWith([20, 21], 100)
    expect(evidence).toEqual({
      commandPids: [20, 21],
      interruptedResult: true,
      workerContinued: true,
    })
  })

  it('resumes the same runtime history and rejects a same-shape missing history cleanly', async () => {
    const firstMessages: SessionMessage[] = []
    const resumedMessages: SessionMessage[] = []
    const workspace = { taskId: 10, workdir: '/case', name: 'resume-contract', num: 1005 }
    let readsAfterCrash = 0
    const firstPrompt = vi.fn(async () => {
      firstMessages.push(assistant(1, '1005'), completed(2))
      return { disposition: 'started-turn' as const }
    })
    const resumedPrompt = vi.fn(async () => {
      resumedMessages.push(
        assistant(1, 'You asked me to remember 1005, so the answer is 1006.'),
        completed(2),
      )
      return { disposition: 'started-turn' as const }
    })
    const firstSession = {
      sessionId: 11,
      taskId: 10,
      agentId: 20,
      workdir: '/case',
      messageStorePath: '/case/store.sqlite',
      runtimeSessionId: 'runtime-history-9',
      workerInstanceId: 'worker-1',
      prompt: firstPrompt,
      handle: {
        runtimeSessionId: 'runtime-history-9',
        prompt: firstPrompt,
      },
      readMessages: () => {
        if (readsAfterCrash > 0) {
          readsAfterCrash++
          if (readsAfterCrash === 3) {
            firstMessages.push(
              row(4, 'control_fact', {
                type: 'session-terminal',
                reason: 'dead',
                workerInstanceId: 'worker-1',
              }),
            )
          }
        }
        return firstMessages
      },
      forceKill: async () => {
        readsAfterCrash = 1
        firstMessages.push(
          row(3, 'control_fact', {
            type: 'session-terminal',
            reason: 'dead',
            workerInstanceId: 'another-worker',
          }),
        )
      },
      close: vi.fn(async () => undefined),
    }
    const resumedSession = {
      sessionId: 11,
      taskId: 10,
      agentId: 20,
      workdir: '/case',
      messageStorePath: '/case/store.sqlite',
      runtimeSessionId: 'runtime-history-9',
      workerInstanceId: 'worker-2',
      prompt: resumedPrompt,
      handle: {
        runtimeSessionId: 'runtime-history-9',
        prompt: resumedPrompt,
      },
      readMessages: () => resumedMessages,
      close: vi.fn(async () => undefined),
    }
    const openSession = vi.fn().mockResolvedValueOnce(firstSession)
    const restartSession = vi.fn(async (previous) => {
      expect(previous).toBe(firstSession)
      expect(firstMessages).toContainEqual(
        expect.objectContaining({
          content: expect.objectContaining({
            reason: 'dead',
            workerInstanceId: 'worker-1',
          }),
        }),
      )
      return resumedSession
    })
    const invalid = new RuntimeWorkerResumeInvalidError('not_found', 'missing')
    const openSessionAttempt = vi.fn(async () => ({
      status: 'failed' as const,
      sessionId: 13,
      error: invalid,
      residue: {
        registryEntry: false,
        workerOwnership: false,
        registeredScope: false,
        scopeAlive: false,
        writerLease: false,
      },
    }))

    const evidence = await runResumeScenario({
      host: { openSession, restartSession, openSessionAttempt } as never,
      workspace: workspace as never,
      num: 1005,
      timeoutMs: 100,
    })

    expect(restartSession).toHaveBeenCalledWith(firstSession)
    expect(firstPrompt.mock.calls[0][0].text).toBe(
      'Remember the number 1005, and reply with 1005 only.',
    )
    expect(resumedPrompt.mock.calls[0][0].text).toBe(
      'What number did I ask you to remember? Reply with that number plus 1 only.',
    )
    expect(openSessionAttempt.mock.calls[0][1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(openSessionAttempt.mock.calls[0][1]).not.toBe('runtime-history-9')
    expect(evidence.valid).toEqual({
      sessionId: 11,
      runtimeSessionId: 'runtime-history-9',
      originalWorkerInstanceId: 'worker-1',
      resumedWorkerInstanceId: 'worker-2',
      remembered: true,
    })
    expect(evidence.invalid).toEqual({ reason: 'not_found', residueClean: true })
    expect(evidence.cleanupSessions).toEqual([firstSession, resumedSession])
    expect(firstSession.close).toHaveBeenCalledOnce()
    expect(resumedSession.close).toHaveBeenCalledOnce()
  })

  it.each([
    ['20260903_12', /^20991231_\d+$/],
    ['ses_f9c8e4435ffeNuzPgICu1llsls', /^ses_[0-9a-f]{26}$/],
    [
      'session_8c30ceae-dec9-40cf-ad83-9108b08b30a2',
      /^session_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    ],
  ])('uses a format-compatible invalid resume id for %s', (runtimeSessionId, pattern) => {
    const missingId = buildMissingRuntimeSessionId(runtimeSessionId)
    expect(missingId).toMatch(pattern)
    expect(missingId).not.toBe(runtimeSessionId)
  })

  it('fails resume when closing the resumed Worker fails', async () => {
    const firstMessages = [assistant(1, '1005'), completed(2)]
    const resumedMessages = [assistant(1, '1006'), completed(2)]
    const firstSession = {
      sessionId: 11,
      taskId: 10,
      agentId: 20,
      workdir: '/case',
      messageStorePath: '/case/store.sqlite',
      runtimeSessionId: 'runtime-history-9',
      workerInstanceId: 'worker-1',
      prompt: async () => ({ disposition: 'started-turn' as const }),
      handle: {
        prompt: async () => ({ disposition: 'started-turn' as const }),
      },
      readMessages: () => firstMessages,
      forceKill: async () => {
        firstMessages.push(
          row(3, 'control_fact', {
            type: 'session-terminal',
            reason: 'dead',
            workerInstanceId: 'worker-1',
          }),
        )
      },
      close: vi.fn(async () => undefined),
    }
    const resumedSession = {
      sessionId: 11,
      taskId: 10,
      agentId: 20,
      workdir: '/case',
      messageStorePath: '/case/store.sqlite',
      runtimeSessionId: 'runtime-history-9',
      workerInstanceId: 'worker-2',
      prompt: async () => ({ disposition: 'started-turn' as const }),
      handle: {
        prompt: async () => ({ disposition: 'started-turn' as const }),
      },
      readMessages: () => resumedMessages,
      close: vi.fn(async () => {
        throw new Error('resumed close failed')
      }),
    }

    await expect(
      runResumeScenario({
        host: {
          openSession: vi.fn().mockResolvedValueOnce(firstSession),
          restartSession: vi.fn().mockResolvedValueOnce(resumedSession),
          openSessionAttempt: vi.fn(async () => ({
            status: 'failed' as const,
            sessionId: 13,
            error: new RuntimeWorkerResumeInvalidError('not_found', 'missing'),
            residue: {
              registryEntry: false,
              workerOwnership: false,
              registeredScope: false,
              scopeAlive: false,
              writerLease: false,
            },
          })),
        } as never,
        workspace: {
          taskId: 10,
          workdir: '/case',
          name: 'resume-contract',
          num: 1005,
        },
        num: 1005,
        timeoutMs: 100,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('resumed close failed') &&
        'cleanupSessions' in error &&
        Array.isArray(error.cleanupSessions) &&
        error.cleanupSessions.length === 2,
    )
  })

  it('requires the assistant token to precede the completed turn fact', async () => {
    const messages: SessionMessage[] = [completed(1), assistant(2, 'FIRST_order')]

    await expect(
      waitForCompletedToken(
        {
          session: { readMessages: () => messages } as never,
          num: 1000,
          timeoutMs: 10,
        },
        'FIRST_order',
        1,
      ),
    ).rejects.toThrow('Timed out waiting for completed turn containing FIRST_order')
  })

  it('closes after a real turn and reads the closed terminal from the retained store', async () => {
    const messages: SessionMessage[] = []
    const session = {
      prompt: async () => {
        messages.push(assistant(1, '1006'), completed(2))
        return { disposition: 'started-turn' as const }
      },
      handle: {
        prompt: async () => {
          messages.push(assistant(1, '1006'), completed(2))
          return { disposition: 'started-turn' as const }
        },
        getCleanupOutcome: () => 'drained',
      },
      readMessages: () => messages,
      close: async () => {
        messages.push(row(3, 'control_fact', { type: 'session-terminal', reason: 'closed' }))
      },
    }

    const evidence = await runCloseScenario({
      session: session as never,
      num: 1006,
      timeoutMs: 100,
    })

    expect(messages[0].content).toEqual(
      expect.objectContaining({
        message: expect.objectContaining({ content: [{ type: 'text', text: '1006' }] }),
      }),
    )

    expect(evidence).toEqual({
      terminalReason: 'closed',
      storeReadableAfterClose: true,
      cleanupOutcome: 'drained',
    })
  })
})

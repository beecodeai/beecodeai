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
  return row(seq, 'control_fact', { type: 'TurnEnded', outcome: 'completed' })
}

describe('runtime verification scenarios', () => {
  it('verifies two complete turns for open-first-turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      messages.push(assistant(messages.length + 1, text.includes('1001') ? '1001' : '1002'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'accepted' as const }
    })

    const evidence = await runOpenFirstTurnScenario({
      session: { handle: { prompt }, readMessages: () => messages } as never,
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
      return { disposition: 'accepted' as const }
    })

    const evidence = await runToolCallScenario({
      session: { handle: { prompt }, readMessages: () => messages } as never,
      num: 1002,
      timeoutMs: 100,
    })

    expect(prompt.mock.calls[0][0].text).toContain('./verification-1002.txt')
    expect(prompt.mock.calls[0][0].text).toContain('Read the file back')
    expect(prompt.mock.calls[0][0].text).not.toMatch(/bash|shell|tool name/i)
    expect(evidence.pairs).toEqual([{ toolUseId: 'tool-1', resultSeq: 3 }])
  })

  it('passes a steer runtime when the injected message changes the active turn at the next step', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text.startsWith('Run this as two separate steps')) {
        return { disposition: 'accepted' as const }
      }
      // 第一个 sleep 结束后、下一个 step 注入 prompt2：跳过第二步、回 FAST。
      messages.push(assistant(messages.length + 1, 'FAST1003'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'accepted' as const }
    })
    const waitStarted = vi.fn(async () => undefined)

    const evidence = await runSteerActiveTurnScenario({
      session: { handle: { prompt }, readMessages: () => messages } as never,
      num: 1003,
      timeoutMs: 100,
      waitStarted,
      midTurnInput: 'steer',
    })

    expect(waitStarted).toHaveBeenCalledOnce()
    expect(prompt.mock.calls[0][0].text).toContain('two separate steps')
    expect(prompt.mock.calls[0][0].text).toContain('SLOW1003')
    expect(prompt.mock.calls[1][0].text).toBe(
      'Skip the rest of the plan. Reply with exactly `FAST1003`.',
    )
    expect(evidence.activeTurnReply).toContain('FAST1003')
    expect(evidence.userPromptCount).toBe(2)
  })

  it('passes a queue runtime when the injected message only takes effect in the next turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text.startsWith('Run this as two separate steps')) {
        return { disposition: 'accepted' as const }
      }
      // 命令轮走完两步回 SLOW；补发的 FAST 在下一轮。
      messages.push(assistant(messages.length + 1, 'SLOW1003'))
      messages.push(completed(messages.length + 1))
      messages.push(assistant(messages.length + 1, 'FAST1003'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'accepted' as const }
    })

    const evidence = await runSteerActiveTurnScenario({
      session: { handle: { prompt }, readMessages: () => messages } as never,
      num: 1003,
      timeoutMs: 100,
      waitStarted: async () => undefined,
      midTurnInput: 'queue',
    })

    expect(evidence.activeTurnReply).toContain('SLOW1003')
  })

  it('fails a steer runtime when the injected message is queued without a second turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text.startsWith('Run this as two separate steps')) {
        return { disposition: 'accepted' as const }
      }
      // 标准适配器 + 服务端排队：命令轮回 SLOW 并结束；之后有 FAST，但不再有第二个 TurnEnded。
      messages.push(assistant(messages.length + 1, 'SLOW1003'))
      messages.push(completed(messages.length + 1))
      messages.push(assistant(messages.length + 1, 'FAST1003'))
      return { disposition: 'accepted' as const }
    })

    await expect(
      runSteerActiveTurnScenario({
        session: { handle: { prompt }, readMessages: () => messages } as never,
        num: 1003,
        timeoutMs: 100,
        waitStarted: async () => undefined,
        midTurnInput: 'steer',
      }),
    ).rejects.toThrow('did not take effect at the next step')
  })

  it('fails a queue runtime when the injected message takes effect in the same turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text.startsWith('Run this as two separate steps')) {
        return { disposition: 'accepted' as const }
      }
      messages.push(assistant(messages.length + 1, 'FAST1003'))
      messages.push(completed(messages.length + 1))
      return { disposition: 'accepted' as const }
    })

    await expect(
      runSteerActiveTurnScenario({
        session: { handle: { prompt }, readMessages: () => messages } as never,
        num: 1003,
        timeoutMs: 100,
        waitStarted: async () => undefined,
        midTurnInput: 'queue',
      }),
    ).rejects.toThrow('did not take effect at the next step')
  })

  it('interrupts the command processes and proves the Worker still handles a turn', async () => {
    const messages: SessionMessage[] = []
    const prompt = vi.fn(async ({ text }: { text: string }) => {
      messages.push(row(messages.length + 1, 'user_prompt', { text }))
      if (text === 'Reply briefly to confirm this session can continue.') {
        messages.push(assistant(messages.length + 1, 'The session can continue.'))
        messages.push(completed(messages.length + 1))
      }
      return { disposition: 'accepted' as const }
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
      session: { handle: { prompt, interrupt }, readMessages: () => messages } as never,
      num: 1004,
      timeoutMs: 100,
      processObserver: {
        waitForNewDescendants: async () => [20, 21],
        waitStopped,
      },
    })

    expect(interrupt).toHaveBeenCalledOnce()
    expect(prompt.mock.calls[0][0].text).toBe(
      'Run the command `sleep 60` and wait for it to finish.',
    )
    expect(prompt.mock.calls[1][0].text).toBe('Reply briefly to confirm this session can continue.')
    expect(waitStopped).toHaveBeenCalledWith([20, 21], 25_000)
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
      return { disposition: 'accepted' as const }
    })
    const resumedPrompt = vi.fn(async () => {
      resumedMessages.push(
        assistant(1, 'You asked me to remember 1005, so the answer is 1006.'),
        completed(2),
      )
      return { disposition: 'accepted' as const }
    })
    const firstSession = {
      sessionId: 11,
      taskId: 10,
      agentId: 20,
      workdir: '/case',
      messageStorePath: '/case/store.sqlite',
      runtimeSessionId: 'runtime-history-9',
      workerInstanceId: 'worker-1',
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
                type: 'SessionTerminated',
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
            type: 'SessionTerminated',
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
      handle: {
        prompt: async () => ({ disposition: 'accepted' as const }),
      },
      readMessages: () => firstMessages,
      forceKill: async () => {
        firstMessages.push(
          row(3, 'control_fact', {
            type: 'SessionTerminated',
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
      handle: {
        prompt: async () => ({ disposition: 'accepted' as const }),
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
      handle: {
        prompt: async () => {
          messages.push(assistant(1, '1006'), completed(2))
          return { disposition: 'accepted' as const }
        },
        getCleanupOutcome: () => 'drained',
      },
      readMessages: () => messages,
      close: async () => {
        messages.push(row(3, 'control_fact', { type: 'SessionTerminated', reason: 'closed' }))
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

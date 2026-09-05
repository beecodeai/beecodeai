import { describe, expect, it, vi } from 'vitest'
import { RuntimeVerificationScenarioFailure } from '../../../src/runtime/verification/curriculum'
import {
  collectRuntimeVerificationCleanupEvidence,
  executeRuntimeVerificationScenario,
} from '../../../src/runtime/verification/curriculum-executor'

describe('runtime verification cleanup evidence', () => {
  it('uses the owned process group when Linux resource controllers are unavailable', async () => {
    const isProcessGroupAlive = vi.fn(() => false)

    const evidence = await collectRuntimeVerificationCleanupEvidence(
      {
        sessionId: 42,
        workerPid: 99_999_999,
        messageStorePath: '/missing/message-store.sqlite',
        scope: { fallbackReason: 'controllers-unavailable' },
      } as never,
      { platform: 'linux', isProcessGroupAlive },
    )

    expect(isProcessGroupAlive).toHaveBeenCalledWith(99_999_999)
    expect(evidence).toEqual({
      kind: 'pgid',
      queries: [
        { what: 'session 42 process group exited', result: true },
        { what: 'session 42 writer lease removed', result: true },
        { what: 'session 42 Worker exited', result: true },
      ],
      verdict: 'clean',
    })
  })

  it('checks the owned negative process group on macOS', async () => {
    const isProcessGroupAlive = vi.fn(() => false)

    const evidence = await collectRuntimeVerificationCleanupEvidence(
      {
        sessionId: 42,
        workerPid: 55,
        messageStorePath: '/missing/message-store.sqlite',
      } as never,
      { platform: 'darwin', isProcessGroupAlive },
    )

    expect(isProcessGroupAlive).toHaveBeenCalledWith(55)
    expect(evidence).toEqual({
      kind: 'pgid',
      queries: [
        { what: 'session 42 process group exited', result: true },
        { what: 'session 42 writer lease removed', result: true },
      ],
      verdict: 'clean',
    })
  })

  it('surfaces an unknown macOS process-group probe error instead of reporting clean', async () => {
    const probeError = Object.assign(new Error('probe failed'), { code: 'EIO' })
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid < 0) throw probeError
      return true
    })
    try {
      await expect(
        collectRuntimeVerificationCleanupEvidence(
          {
            sessionId: 42,
            workerPid: 55,
            messageStorePath: '/missing/message-store.sqlite',
          } as never,
          { platform: 'darwin' },
        ),
      ).rejects.toBe(probeError)
    } finally {
      kill.mockRestore()
    }
  })

  it('attaches cleanup evidence when a case fails', async () => {
    const session = {
      sessionId: 42,
      workerPid: null,
      messageStorePath: '/missing/message-store.sqlite',
      scope: { fallbackReason: 'non-linux' },
      handle: {
        prompt: async () => {
          throw new Error('prompt failed')
        },
      },
      readMessages: () => [],
      close: vi.fn(async () => undefined),
    }

    await expect(
      executeRuntimeVerificationScenario({
        host: { openSession: async () => session } as never,
        name: 'open-first-turn',
        num: 1234,
        timeoutMs: 10,
        workspace: {
          taskId: 1,
          workdir: '/case',
          name: 'open-first-turn',
          num: 1234,
        },
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RuntimeVerificationScenarioFailure && error.execution.cleanup.length === 1,
    )
  })
})

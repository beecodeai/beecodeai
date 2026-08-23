import { describe, expect, it, vi } from 'vitest'
import { RuntimeVerificationScenarioFailure } from '../../../src/runtime/verification/curriculum'
import {
  collectRuntimeVerificationCleanupEvidence,
  executeRuntimeVerificationScenario,
} from '../../../src/runtime/verification/curriculum-executor'

describe('runtime verification cleanup evidence', () => {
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
        nonce: 'failure',
        timeoutMs: 10,
        workspace: {
          taskId: 1,
          workdir: '/case',
          name: 'open-first-turn',
          nonce: 'failure',
        },
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof RuntimeVerificationScenarioFailure && error.execution.cleanup.length === 1,
    )
  })
})

import { describe, expect, it, vi } from 'vitest'
import { createAcceptanceHandlers } from '../../src/handlers/acceptance'

describe('daemon acceptance handlers', () => {
  it('terminates the requested Worker and returns its exact instance identity', async () => {
    const terminateWorker = vi.fn(async () => ({
      sessionId: 335153,
      instanceId: 'worker-instance-1',
    }))
    const handlers = createAcceptanceHandlers({
      terminateWorker,
      scheduleAbnormalExit: vi.fn(),
    })

    await expect(handlers.terminateWorker({} as never, { sessionId: 335153 })).resolves.toEqual({
      status: 'terminated',
      sessionId: 335153,
      workerInstanceId: 'worker-instance-1',
    })
    expect(terminateWorker).toHaveBeenCalledWith(335153)
    await expect(
      handlers.terminateWorker({} as never, { sessionId: 335153, extra: true } as never),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('schedules a non-zero abnormal Daemon exit after accepting an empty request', async () => {
    const scheduleAbnormalExit = vi.fn()
    let afterResponse: (() => void) | undefined
    const handlers = createAcceptanceHandlers({
      terminateWorker: vi.fn(),
      scheduleAbnormalExit,
    })

    await expect(
      handlers.terminateSelf(
        {
          deferAfterResponse: (callback: () => void) => {
            afterResponse = callback
          },
        } as never,
        {},
      ),
    ).resolves.toEqual({
      status: 'scheduled',
      exitCode: 1,
    })
    expect(scheduleAbnormalExit).not.toHaveBeenCalled()
    afterResponse?.()
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
    await expect(
      handlers.terminateSelf({} as never, { graceful: true } as never),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})

import { describe, expect, it, vi } from 'vitest'
import { createAcceptanceHandlers } from '../../src/handlers/acceptance'

describe('daemon acceptance handlers', () => {
  it('terminates the requested Worker and returns its exact instance identity', async () => {
    const terminateWorker = vi.fn(async () => ({
      sessionId: 335153,
      instanceId: 'worker-instance-1',
    }))
    const handlers = createAcceptanceHandlers({
      getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
      terminateWorker,
      scheduleAbnormalExit: vi.fn(),
    })

    const request = {
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      sessionId: 335153,
    }
    await expect(handlers.terminateWorker({} as never, request)).resolves.toEqual({
      status: 'terminated',
      ...request,
      workerInstanceId: 'worker-instance-1',
    })
    expect(terminateWorker).toHaveBeenCalledWith(335153)
    await expect(
      handlers.terminateWorker({} as never, { ...request, extra: true } as never),
    ).resolves.toEqual({
      status: 'terminated',
      ...request,
      workerInstanceId: 'worker-instance-1',
    })
  })

  it('schedules a non-zero abnormal Daemon exit after accepting an empty request', async () => {
    const scheduleAbnormalExit = vi.fn()
    let afterResponse: (() => void) | undefined
    const handlers = createAcceptanceHandlers({
      getIdentity: () => ({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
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
        { computerId: 41, daemonInstanceId: 'daemon-instance-1' },
      ),
    ).resolves.toEqual({
      status: 'scheduled',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      exitCode: 1,
    })
    expect(scheduleAbnormalExit).not.toHaveBeenCalled()
    afterResponse?.()
    expect(scheduleAbnormalExit).toHaveBeenCalledOnce()
    const secondAfterResponse = vi.fn()
    await expect(
      handlers.terminateSelf(
        { deferAfterResponse: secondAfterResponse } as never,
        {
          computerId: 41,
          daemonInstanceId: 'daemon-instance-1',
          graceful: true,
        } as never,
      ),
    ).resolves.toEqual({
      status: 'scheduled',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      exitCode: 1,
    })
    expect(secondAfterResponse).toHaveBeenCalledOnce()
  })
})

import { describe, expect, it, vi } from 'vitest'
import {
  collectDescendantPids,
  createRuntimeVerificationProcessObserver,
} from '../../../src/runtime/verification/process-probe'

describe('runtime verification process observer', () => {
  it('collects the root and its descendant closure', () => {
    expect(
      collectDescendantPids(20, [
        { pid: 10, parentPid: 1 },
        { pid: 20, parentPid: 10 },
        { pid: 21, parentPid: 20 },
        { pid: 22, parentPid: 21 },
        { pid: 30, parentPid: 10 },
      ]),
    ).toEqual([20, 21, 22])
  })

  it('waits for a stable descendant set that was absent from the baseline', async () => {
    const readProcesses = vi
      .fn<() => Array<{ pid: number; parentPid: number }>>()
      .mockReturnValueOnce([
        { pid: 20, parentPid: 1 },
        { pid: 21, parentPid: 20 },
      ])
      .mockReturnValueOnce([
        { pid: 20, parentPid: 1 },
        { pid: 21, parentPid: 20 },
        { pid: 30, parentPid: 20 },
      ])
      .mockReturnValue([
        { pid: 20, parentPid: 1 },
        { pid: 21, parentPid: 20 },
        { pid: 30, parentPid: 20 },
        { pid: 31, parentPid: 30 },
      ])
    const observer = createRuntimeVerificationProcessObserver({
      rootPid: 20,
      platform: 'linux',
      readProcesses,
    })

    await expect(observer.waitForNewDescendants(500)).resolves.toEqual([30, 31])
  })

  it('times out when the Worker starts no new command process', async () => {
    const readProcesses = vi.fn(() => [{ pid: 20, parentPid: 1 }])
    const observer = createRuntimeVerificationProcessObserver({
      rootPid: 20,
      platform: 'linux',
      readProcesses,
    })

    await expect(observer.waitForNewDescendants(10)).rejects.toThrow(
      'Timed out waiting for the Runtime command process to start',
    )
  })
})

import { describe, expect, it, vi } from 'vitest'
import { WindowsDesktopResourceScope } from '../../src/resources/windows-desktop-scope'

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

describe('WindowsDesktopResourceScope', () => {
  it('attaches one positive desktop container PID idempotently', async () => {
    const scope = new WindowsDesktopResourceScope(41, { killImpl: vi.fn() })

    await expect(scope.attachPid(700)).resolves.toBeUndefined()
    await expect(scope.attachPid(700)).resolves.toBeUndefined()
    await expect(scope.attachPid(701)).rejects.toThrow('already attached to desktop container 700')
    await expect(
      new WindowsDesktopResourceScope(42, { killImpl: vi.fn() }).attachPid(0),
    ).rejects.toThrow('positive safe integer')
  })

  it('rejects a desktop container that is already absent at attach time', async () => {
    const scope = new WindowsDesktopResourceScope(41, {
      killImpl: vi.fn(() => {
        throw errno('ESRCH')
      }),
    })

    await expect(scope.attachPid(700)).rejects.toThrow('desktop container 700 is not alive')
  })

  it('kills and probes the attached desktop container by PID', async () => {
    let killed = false
    const killImpl = vi.fn((_pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === 'SIGKILL') killed = true
      if (signal === 0 && killed) throw errno('ESRCH')
      return true
    })
    const scope = new WindowsDesktopResourceScope(41, { killImpl })
    await scope.attachPid(700)

    await expect(scope.kill()).resolves.toBeUndefined()
    await expect(scope.isAlive()).resolves.toBe(false)
    await expect(scope.waitUntilEmpty(10)).resolves.toBe(true)
    expect(killImpl).toHaveBeenCalledWith(700, 'SIGKILL')
    expect(killImpl).toHaveBeenCalledWith(700, 0)
  })

  it.each(['EPERM', 'EIO'])('surfaces %s instead of reporting the host empty', async (code) => {
    let attached = false
    const scope = new WindowsDesktopResourceScope(41, {
      killImpl: vi.fn(() => {
        if (!attached) {
          attached = true
          return true
        }
        throw errno(code)
      }),
    })
    await scope.attachPid(700)

    await expect(scope.isAlive()).rejects.toMatchObject({ code })
    await expect(scope.waitUntilEmpty(10)).rejects.toMatchObject({ code })
    await expect(scope.kill()).rejects.toMatchObject({ code })
  })

  it('times out while the desktop container remains alive and refuses to close it', async () => {
    const scope = new WindowsDesktopResourceScope(41, {
      killImpl: vi.fn(() => true),
      pollIntervalMs: 1,
    })
    await scope.attachPid(700)

    await expect(scope.waitUntilEmpty(2)).resolves.toBe(false)
    await expect(scope.close()).rejects.toThrow('desktop container 700 is still alive')
  })

  it('returns unsupported zero resource statistics and unlimited CPU', async () => {
    const scope = new WindowsDesktopResourceScope(41, { killImpl: vi.fn() })

    await expect(scope.stats()).resolves.toMatchObject({
      cpuUsageUsec: 0,
      memoryCurrent: 0,
      pidsCurrent: 0,
    })
    await expect(scope.readCpuMax()).resolves.toEqual({
      quota: 0,
      period: 100_000,
      isMax: true,
    })
  })
})

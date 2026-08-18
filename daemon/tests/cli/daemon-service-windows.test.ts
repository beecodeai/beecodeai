import { describe, expect, it } from 'vitest'
import { WindowsDaemonService } from '../../src/cli/daemon-service-windows'

describe('Windows daemon service boundary', () => {
  it('reports unavailable service operations without claiming success', async () => {
    const service = new WindowsDaemonService(async () => false)

    await expect(service.install()).resolves.toMatchObject({
      service: 'unavailable',
      message: expect.stringContaining('daemon run'),
    })
    await expect(service.start()).resolves.toMatchObject({ service: 'unavailable' })
    await expect(service.stop()).resolves.toMatchObject({ service: 'unavailable' })
    await expect(service.restart()).resolves.toMatchObject({ service: 'unavailable' })
    await expect(service.uninstall()).resolves.toMatchObject({ service: 'unavailable' })
  })

  it('distinguishes the unavailable service from a reachable foreground daemon', async () => {
    const service = new WindowsDaemonService(async () => true)
    await expect(service.status()).resolves.toEqual({
      service: 'unavailable',
      active: true,
      mode: 'foreground',
    })
  })
})

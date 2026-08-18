import { describe, expect, it, vi } from 'vitest'
import { installDaemon } from '../../src/cli/daemon-install'

describe('daemon install orchestration', () => {
  it('writes validated identity before installing and restarting the service', async () => {
    const calls: string[] = []
    const writeConfig = vi.fn(async (_config) => {
      calls.push('config')
    })
    const installService = vi.fn(async () => {
      calls.push('service')
    })

    await installDaemon(
      { computerId: 248727, serverUrl: 'https://server.example.com/' },
      { writeConfig, installService },
    )

    expect(writeConfig).toHaveBeenCalledWith({
      computerId: 248727,
      serverUrl: 'https://server.example.com',
    })
    expect(installService).toHaveBeenCalledOnce()
    expect(calls).toEqual(['config', 'service'])
  })

  it('does not modify configuration or service state for invalid input', async () => {
    const writeConfig = vi.fn()
    const installService = vi.fn()

    await expect(
      installDaemon(
        { computerId: 0, serverUrl: 'https://server.example.com' },
        { writeConfig, installService },
      ),
    ).rejects.toThrow(/computerId/)
    expect(writeConfig).not.toHaveBeenCalled()
    expect(installService).not.toHaveBeenCalled()
  })

  it('propagates configuration and service failures', async () => {
    await expect(
      installDaemon(
        { computerId: 248727, serverUrl: 'https://server.example.com' },
        {
          writeConfig: async () => {
            throw new Error('disk full')
          },
          installService: vi.fn(),
        },
      ),
    ).rejects.toThrow('disk full')

    await expect(
      installDaemon(
        { computerId: 248727, serverUrl: 'https://server.example.com' },
        {
          writeConfig: vi.fn(),
          installService: async () => {
            throw new Error('systemd failed')
          },
        },
      ),
    ).rejects.toThrow('systemd failed')
  })
})

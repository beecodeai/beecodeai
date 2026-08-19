import { describe, expect, it, vi } from 'vitest'
import {
  assertServiceInstallInvocation,
  installDaemon,
  mergeInstallRollbackError,
} from '../../src/cli/daemon-install'

describe('daemon install orchestration', () => {
  it('rejects source invocations only when installing a Unix service', () => {
    expect(() => assertServiceInstallInvocation('linux', ['--import', 'tsx'])).toThrow(
      /发布包 install\.sh\/install\.ps1/,
    )
    expect(() => assertServiceInstallInvocation('darwin', ['src/cli/index.ts'])).toThrow(
      /发布包 install\.sh\/install\.ps1/,
    )
    expect(() => assertServiceInstallInvocation('linux', [])).not.toThrow()
    expect(() => assertServiceInstallInvocation('darwin', [])).not.toThrow()
  })

  it('does not apply the Unix service guard on Windows', () => {
    expect(() => assertServiceInstallInvocation('win32', ['--import', 'tsx'])).not.toThrow()
  })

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

  it('keeps the original failure and exposes rollback failures', () => {
    const result = mergeInstallRollbackError(new Error('service failed'), [
      new Error('restore failed'),
    ])
    expect(result.message).toContain('service failed')
    expect(result.message).toContain('restore failed')
    expect(result).toBeInstanceOf(AggregateError)
  })
})

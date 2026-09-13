import { describe, expect, it, vi } from 'vitest'
import {
  assertServiceInstallInvocation,
  installDaemon,
  mergeInstallRollbackError,
} from '../../src/cli/daemon-install'
import { MacOSDaemonService } from '../../src/cli/daemon-service-macos'

const input = {
  computerId: 248727,
  serverUrl: 'https://server.example.com',
  enrollmentCode: 'AB7KM3Q9X2P4',
}
const finalConfig = {
  computerId: 248727,
  serverUrl: 'https://server.example.com',
  computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}

function enrollmentSuccess() {
  return vi.fn(async () => Response.json(finalConfig))
}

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
      { ...input, serverUrl: 'https://server.example.com/' },
      { writeConfig, installService, fetch: enrollmentSuccess() },
    )

    expect(writeConfig).toHaveBeenCalledWith(finalConfig)
    expect(installService).toHaveBeenCalledOnce()
    expect(calls).toEqual(['config', 'service'])
  })

  it('re-enrolls and overwrites the final config on every repeated install', async () => {
    const fetch = enrollmentSuccess()
    const writeConfig = vi.fn()
    const installService = vi.fn()

    await installDaemon(input, { fetch, writeConfig, installService })
    await installDaemon(input, { fetch, writeConfig, installService })

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(writeConfig).toHaveBeenCalledTimes(2)
    expect(writeConfig).toHaveBeenNthCalledWith(1, finalConfig)
    expect(writeConfig).toHaveBeenNthCalledWith(2, finalConfig)
    expect(installService).toHaveBeenCalledTimes(2)
  })

  it('recognizes a business error envelope only on a failed HTTP response', async () => {
    await expect(
      installDaemon(input, {
        writeConfig: vi.fn(),
        installService: vi.fn(),
        fetch: vi.fn(async () =>
          Response.json(
            {
              code: 'EnrollmentCodeExpired',
              message: 'Enrollment code has expired',
              futureDetail: true,
            },
            { status: 418 },
          ),
        ),
      }),
    ).rejects.toThrow('EnrollmentCodeExpired: Enrollment code has expired')

    await expect(
      installDaemon(input, {
        writeConfig: vi.fn(),
        installService: vi.fn(),
        fetch: vi.fn(async () =>
          Response.json({ code: 'EnrollmentCodeExpired', message: 'Enrollment code has expired' }),
        ),
      }),
    ).rejects.toThrow('Enrollment returned an invalid success response')
  })

  it('does not modify configuration or service state for invalid input', async () => {
    const writeConfig = vi.fn()
    const installService = vi.fn()

    await expect(
      installDaemon(
        { ...input, computerId: 0 },
        { writeConfig, installService, fetch: enrollmentSuccess() },
      ),
    ).rejects.toThrow(/computerId/)
    expect(writeConfig).not.toHaveBeenCalled()
    expect(installService).not.toHaveBeenCalled()
  })

  it('propagates configuration and service failures', async () => {
    await expect(
      installDaemon(input, {
        writeConfig: async () => {
          throw new Error('disk full')
        },
        installService: vi.fn(),
        fetch: enrollmentSuccess(),
      }),
    ).rejects.toThrow('disk full')

    await expect(
      installDaemon(input, {
        writeConfig: vi.fn(),
        installService: async () => {
          throw new Error('systemd failed')
        },
        fetch: enrollmentSuccess(),
      }),
    ).rejects.toThrow('systemd failed')
  })

  it('restores the previous configuration when service installation fails', async () => {
    const calls: string[] = []
    await expect(
      installDaemon(input, {
        writeConfig: async () => calls.push('write-new-config'),
        installService: async () => {
          calls.push('install-service')
          throw new Error('launchd failed')
        },
        rollbackConfig: async () => calls.push('restore-old-config'),
        fetch: enrollmentSuccess(),
      }),
    ).rejects.toThrow('launchd failed')
    expect(calls).toEqual(['write-new-config', 'install-service', 'restore-old-config'])
  })

  it('restores configuration before returning failure to the outer macOS installer', async () => {
    const calls: string[] = []
    let configurationRestored = false
    const rollbackConfig = async () => {
      if (configurationRestored) return
      calls.push('restore-old-config')
      configurationRestored = true
    }
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/usr/local/libexec/beecodeai-v6/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        readPlist: async () => null,
        writePlist: async () => calls.push('write-system-plist'),
        restorePlist: async () => calls.push('restore-legacy-plist'),
        restoreConfiguration: rollbackConfig,
        runLaunchctl: async (args) => {
          if (args[0] === 'bootstrap' && args[1] === 'system') {
            calls.push('bootstrap-system')
            throw new Error('system bootstrap failed')
          }
          if (args[0] === 'bootstrap') calls.push('bootstrap-legacy')
          else calls.push('bootout-legacy')
        },
        removePlist: async () => undefined,
        readActive: async () => false,
        readLegacyActive: async () => true,
        tailLogs: async () => undefined,
      },
    )

    await expect(
      installDaemon(input, {
        fetch: enrollmentSuccess(),
        writeConfig: async () => calls.push('write-new-config'),
        installService: async () => service.install(),
        rollbackConfig,
      }),
    ).rejects.toThrow(/system bootstrap failed/)
    expect(calls).toEqual([
      'write-new-config',
      'write-system-plist',
      'bootout-legacy',
      'bootstrap-system',
      'restore-legacy-plist',
      'restore-old-config',
    ])
  })

  it('keeps service and rollback failures in one error', async () => {
    await expect(
      installDaemon(input, {
        writeConfig: vi.fn(),
        installService: async () => {
          throw new Error('launchd failed')
        },
        rollbackConfig: async () => {
          throw new Error('config restore failed')
        },
        fetch: enrollmentSuccess(),
      }),
    ).rejects.toThrow(/launchd failed; rollback failed: config restore failed/)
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

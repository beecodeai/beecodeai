import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  assertServiceInstallInvocation,
  installDaemon,
  mergeInstallRollbackError,
  resolveDesktopExecutableEscalationArgv,
  resolveInstallEscalation,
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
  // 注册响应只回 token；serverUrl/computerId 以配置码为准。
  return vi.fn(async () => Response.json({ computerToken: finalConfig.computerToken }))
}

describe('daemon install orchestration', () => {
  it('rejects source invocations only when installing a Unix service', () => {
    expect(() => assertServiceInstallInvocation('linux', ['--import', 'tsx'])).toThrow(
      /发布包内的 beecodeai 二进制/,
    )
    expect(() => assertServiceInstallInvocation('darwin', ['src/cli/index.ts'])).toThrow(
      /发布包内的 beecodeai 二进制/,
    )
    expect(() => assertServiceInstallInvocation('linux', [])).not.toThrow()
    expect(() => assertServiceInstallInvocation('darwin', [])).not.toThrow()
  })

  it('does not apply the Unix service guard on Windows', () => {
    expect(() => assertServiceInstallInvocation('win32', ['--import', 'tsx'])).not.toThrow()
  })

  it('builds sudo and su re-entry commands that replay the whole invocation', () => {
    const escalation = resolveInstallEscalation({
      platform: 'linux',
      uid: 1000,
      executable: '/home/alice/.beecodeai-v6/bin/beecodeai',
      argsPrefix: [],
      argv: ['daemon', 'install', '--deployment', 'v6', '--config', "beecodeai_x'y"],
    })
    expect(escalation).not.toBeNull()
    expect(escalation?.sudo).toEqual({
      command: 'sudo',
      args: [
        '--',
        '/home/alice/.beecodeai-v6/bin/beecodeai',
        'daemon',
        'install',
        '--deployment',
        'v6',
        '--config',
        "beecodeai_x'y",
      ],
    })
    expect(escalation?.su.command).toBe('su')
    expect(escalation?.su.args[0]).toBe('-c')
    expect(escalation?.su.args[1]).toContain("'beecodeai_x'\\''y'")
    expect(escalation?.su.args[2]).toBe('root')
  })

  it('appends the extra argv (e.g. --desktop-executable) to both sudo and su replays', () => {
    const escalation = resolveInstallEscalation({
      platform: 'linux',
      uid: 1000,
      executable: '/home/alice/.beecodeai-v6/bin/beecodeai',
      argsPrefix: [],
      argv: ['daemon', 'install', '--deployment', 'v6'],
      extraArgv: ['--desktop-executable', '/tmp/pkg/beecodeai-desktop'],
    })
    expect(escalation?.sudo.args).toEqual([
      '--',
      '/home/alice/.beecodeai-v6/bin/beecodeai',
      'daemon',
      'install',
      '--deployment',
      'v6',
      '--desktop-executable',
      '/tmp/pkg/beecodeai-desktop',
    ])
    expect(escalation?.su.args[1]).toContain("'--desktop-executable' '/tmp/pkg/beecodeai-desktop'")
  })

  it('turns BEECODEAI_DESKTOP_BINARY into --desktop-executable when no explicit option is set', () => {
    expect(
      resolveDesktopExecutableEscalationArgv({
        desktopExecutableOption: undefined,
        desktopExecutableEnv: './dist/beecodeai-desktop',
      }),
    ).toEqual(['--desktop-executable', resolve('./dist/beecodeai-desktop')])
  })

  it('keeps an explicit --desktop-executable and ignores the env source', () => {
    expect(
      resolveDesktopExecutableEscalationArgv({
        desktopExecutableOption: '/opt/host/beecodeai-desktop',
        desktopExecutableEnv: './dist/beecodeai-desktop',
      }),
    ).toEqual([])
  })

  it('does not append --desktop-executable for a blank env value', () => {
    expect(
      resolveDesktopExecutableEscalationArgv({
        desktopExecutableOption: undefined,
        desktopExecutableEnv: '   ',
      }),
    ).toEqual([])
  })

  it('only escalates for non-root POSIX installs', () => {
    const base = { executable: '/opt/beecodeai', argsPrefix: [], argv: ['daemon', 'install'] }
    expect(resolveInstallEscalation({ ...base, platform: 'linux', uid: 0 })).toBeNull()
    expect(resolveInstallEscalation({ ...base, platform: 'darwin', uid: 0 })).toBeNull()
    expect(resolveInstallEscalation({ ...base, platform: 'win32', uid: 1000 })).toBeNull()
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
          if (args[0] === 'enable') calls.push('enable-system')
          else if (args[0] === 'bootstrap') calls.push('bootstrap-legacy')
          else calls.push('bootout-legacy')
        },
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
      'v6',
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
      'enable-system',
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

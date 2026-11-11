import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  assertNoLegacyMacOSInstallation,
  MacOSDaemonService,
  resolveMacOSInstallTarget,
} from '../../src/cli/daemon-service-macos'

describe('macOS legacy install detection', () => {
  it('fails only for the same deployment scope and ignores other deployments', () => {
    const home = mkdtempSync(join(tmpdir(), 'beecodeai-legacy-'))
    try {
      mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
      writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.beecodeai.daemon.v6.plist'), 'x')
      expect(() =>
        assertNoLegacyMacOSInstallation({
          deployment: 'v6',
          home,
          isUserServiceLoaded: () => false,
        }),
      ).toThrow(/user LaunchAgent/)
      expect(() =>
        assertNoLegacyMacOSInstallation({
          deployment: 'v7',
          home,
          isUserServiceLoaded: () => false,
        }),
      ).not.toThrow()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fails when the same deployment user service is loaded', () => {
    expect(() =>
      assertNoLegacyMacOSInstallation({
        deployment: 'v6',
        home: '/nonexistent',
        isUserServiceLoaded: () => true,
      }),
    ).toThrow(/user service detected/)
  })
})

describe('macOS install target', () => {
  const readAccount = (user: string) => ({
    user,
    group: 'staff',
    uid: 501,
    gid: 20,
    home: '/Users/alice',
    shell: '/bin/zsh',
  })

  it('resolves the original sudo user from the account database', () => {
    expect(resolveMacOSInstallTarget({ SUDO_USER: 'alice' }, readAccount, undefined, 'v6')).toEqual(
      {
        user: 'alice',
        group: 'staff',
        uid: 501,
        gid: 20,
        home: '/Users/alice',
        shell: '/bin/zsh',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
      },
    )
  })

  it('allows a direct root install and still rejects a different existing owner', () => {
    expect(resolveMacOSInstallTarget({}, readAccount, undefined, 'v6')).toMatchObject({
      user: 'root',
      executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
    })
    expect(
      resolveMacOSInstallTarget({ SUDO_USER: 'root' }, readAccount, undefined, 'v6'),
    ).toMatchObject({ user: 'root' })
    expect(() =>
      resolveMacOSInstallTarget({ SUDO_USER: 'alice' }, readAccount, 'bob', 'v6'),
    ).toThrow(/belongs to bob/)
  })

  it.each([
    [{ home: 'Users/alice' }, /home/],
    [{ shell: 'bin/zsh' }, /shell/],
    [{ uid: 0 }, /uid/],
    [{ group: 'staff\nroot' }, /control/],
  ])('rejects an unsafe account record %j', (override, expected) => {
    expect(() =>
      resolveMacOSInstallTarget(
        { SUDO_USER: 'alice' },
        (user) => ({
          ...readAccount(user),
          ...override,
        }),
        undefined,
        'v6',
      ),
    ).toThrow(expected)
  })
})

describe('macOS daemon service', () => {
  it('keeps the definition and disables an already stopped service with start:false', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        readPlist: async () => '<old-plist/>',
        writePlist: async () => calls.push('write'),
        runLaunchctl: async (args) => calls.push(args.join(' ')),
        removePlist: async () => undefined,
        readActive: async () => false,
        wait: async () => undefined,
        waitAttempts: 2,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install({ start: false })).resolves.toEqual({
      service: 'com.beecodeai.daemon.v6',
      active: false,
    })
    expect(calls).toEqual(['sign', 'write', 'disable system/com.beecodeai.daemon.v6'])
  })

  it('installs and starts a fresh system job', async () => {
    const calls: string[] = []
    let systemActive = false
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        readPlist: async () => null,
        writePlist: async () => calls.push('write-system'),
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootstrap' && args[1] === 'system') systemActive = true
        },
        removePlist: async () => undefined,
        readActive: async () => systemActive,
        removeLegacyPlist: async () => calls.push('remove-legacy'),
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await service.install()
    expect(calls).toEqual([
      'sign',
      'write-system',
      'enable system/com.beecodeai.daemon.v6',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
    ])
  })

  it('derives label, plist path and plist environment from the deployment', async () => {
    const calls: string[] = []
    let plist = ''
    let systemActive = false
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-mac-test1/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        readPlist: async () => null,
        writePlist: async (content) => {
          plist = content
          calls.push('write-system')
        },
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootstrap' && args[1] === 'system') systemActive = true
        },
        removePlist: async () => undefined,
        readActive: async () => systemActive,
        removeLegacyPlist: async () => calls.push('remove-legacy'),
        tailLogs: async () => undefined,
      },
      'mac-test1',
      9702,
    )

    await expect(service.install()).resolves.toEqual({
      service: 'com.beecodeai.daemon.mac-test1',
      active: true,
    })
    expect(calls).toEqual([
      'sign',
      'write-system',
      'enable system/com.beecodeai.daemon.mac-test1',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.mac-test1.plist',
    ])
    expect(plist).toContain('<string>com.beecodeai.daemon.mac-test1</string>')
    expect(plist).toContain('<string>/Users/alice/.beecodeai-mac-test1/bin/beecodeai</string>')
    expect(plist).toContain(
      '<key>WorkingDirectory</key>\n\t<string>/Users/alice/.beecodeai-mac-test1</string>',
    )
    expect(plist).toContain('<key>BEECODEAI_ENV</key>\n\t\t\t<string>mac-test1</string>')
    expect(plist).toContain('<key>BEECODEAI_PORT</key>\n\t\t\t<string>9702</string>')
    expect(plist).toContain(
      '/Users/alice/.beecodeai-mac-test1/logs/beecodeai-daemon-mac-test1.out.log',
    )
  })

  it('restores the previous definition when system startup fails', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        readPlist: async () => null,
        writePlist: async () => calls.push('write-system'),
        restorePlist: async (content) => calls.push(`restore:${content ?? 'absent'}`),
        restoreConfiguration: async () => calls.push('restore-config'),
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootstrap' && args[1] === 'system') throw new Error('bootstrap failed')
        },
        removePlist: async () => undefined,
        readActive: async () => false,
        removeLegacyPlist: async () => calls.push('remove-legacy'),
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/bootstrap failed/)
    expect(calls).toEqual([
      'write-system',
      'enable system/com.beecodeai.daemon.v6',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'restore:absent',
      'restore-config',
    ])
  })

  it('does not restart the previous job when configuration restoration fails', async () => {
    const bootstrapDomains: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        readPlist: async () => null,
        writePlist: async () => undefined,
        restorePlist: async () => undefined,
        restoreConfiguration: async () => {
          throw new Error('config restore failed')
        },
        runLaunchctl: async (args) => {
          if (args[0] !== 'bootstrap') return
          bootstrapDomains.push(args[1] ?? '')
          if (args[1] === 'system') throw new Error('system bootstrap failed')
        },
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/config restore failed/)
    expect(bootstrapDomains).toEqual(['system'])
  })

  it('does not restart the previous job when definition restoration fails', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        readPlist: async () => null,
        writePlist: async () => undefined,
        restorePlist: async () => {
          throw new Error('definition restore failed')
        },
        restoreConfiguration: async () => calls.push('restore-config'),
        runLaunchctl: async (args) => {
          if (args[0] !== 'bootstrap') return
          calls.push(`bootstrap:${args[1]}`)
          if (args[1] === 'system') throw new Error('system bootstrap failed')
        },
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/definition restore failed/)
    expect(calls).toEqual(['bootstrap:system', 'restore-config'])
  })

  it('does not restart the previous job when the failed system job cannot be stopped', async () => {
    const calls: string[] = []
    let systemActive = false
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        readPlist: async () => null,
        writePlist: async () => undefined,
        restorePlist: async () => calls.push('restore-definition'),
        restoreConfiguration: async () => calls.push('restore-config'),
        runLaunchctl: async (args) => {
          if (args[0] === 'bootstrap' && args[1] === 'system') {
            calls.push('bootstrap-system')
            systemActive = true
            throw new Error('system bootstrap failed after loading')
          }
          if (args[0] === 'bootout') {
            if (args[1] === 'system') {
              calls.push('bootout-system')
              throw new Error('system bootout failed')
            }
            calls.push('bootout-legacy')
            return
          }
          if (args[0] === 'bootstrap') calls.push('bootstrap-legacy')
        },
        removePlist: async () => undefined,
        readActive: async () => systemActive,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/system bootout failed/)
    expect(calls).toEqual([
      'bootstrap-system',
      'bootout-system',
      'restore-definition',
      'restore-config',
    ])
  })

  it('signs and verifies before writing or bootstrapping the system LaunchDaemon', async () => {
    const calls: string[] = []
    let active = true
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        writePlist: async () => calls.push('write'),
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          active = args[0] === 'bootstrap'
        },
        removePlist: async () => undefined,
        readActive: async () => active,
        wait: async () => undefined,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await service.install()
    expect(calls).toEqual([
      'sign',
      'write',
      'bootout system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'enable system/com.beecodeai.daemon.v6',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
    ])
  })

  it('does not write or bootstrap when signing fails', async () => {
    const writePlist = vi.fn()
    const runLaunchctl = vi.fn()
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => {
          throw new Error('codesign failed')
        },
        writePlist,
        runLaunchctl,
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow('codesign failed')
    expect(writePlist).not.toHaveBeenCalled()
    expect(runLaunchctl).not.toHaveBeenCalled()
  })

  it('boots out an active job and keeps the definition with start:false', async () => {
    const calls: string[] = []
    let active = true
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        writePlist: async () => calls.push('write'),
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootout') active = false
        },
        removePlist: async () => calls.push('remove'),
        readActive: async () => active,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install({ start: false })).resolves.toEqual({
      service: 'com.beecodeai.daemon.v6',
      active: false,
    })
    expect(calls).toEqual([
      'sign',
      'write',
      'bootout system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'disable system/com.beecodeai.daemon.v6',
    ])
  })

  it('restarts with bounded bootout then bootstrap', async () => {
    const calls: string[] = []
    let active = true
    let healthChecks = 0
    let registerChecks = 0
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async (args) => {
          calls.push(args[0] ?? '')
          if (args[0] === 'bootout') active = false
          if (args[0] === 'bootstrap') active = true
        },
        removePlist: async () => undefined,
        readActive: async () => active,
        readHealth: async () => ++healthChecks >= 2,
        readRegistered: async () => ++registerChecks >= 2,
        wait: async () => undefined,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await service.restart()
    expect(calls).toEqual(['enable', 'bootout', 'bootstrap'])
    expect(healthChecks).toBe(3)
    expect(registerChecks).toBe(2)
  })

  it('treats stopping an already stopped service as idempotent', async () => {
    const runLaunchctl = vi.fn()
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl,
        removePlist: async () => undefined,
        readActive: async () => false,
        wait: async () => undefined,
        waitAttempts: 2,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.stop()).resolves.toMatchObject({ active: false })
    expect(runLaunchctl).not.toHaveBeenCalled()
  })

  it('reports definition and running state independently', async () => {
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async () => undefined,
        removePlist: async () => undefined,
        definitionExists: async () => true,
        readActive: async () => false,
        readHealth: async () => true,
        readRegistered: async () => false,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.status()).resolves.toEqual({
      service: 'com.beecodeai.daemon.v6',
      mode: 'launch-daemon',
      domain: 'system',
      defined: true,
      active: false,
      health: true,
      registered: false,
    })
  })

  it('uninstalls the definition, legacy residue, and system artifacts', async () => {
    const calls: string[] = []
    let active = true
    let healthy = true
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootout') {
            active = false
            healthy = false
          }
        },
        removePlist: async () => calls.push('remove-system-plist'),
        removeLegacyPlist: async () => calls.push('remove-legacy-plist'),
        removeInstallation: async () => calls.push('remove-system-artifacts'),
        readActive: async () => active,
        readHealth: async () => healthy,
        wait: async () => undefined,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await service.uninstall()
    expect(calls).toEqual([
      'bootout system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'enable system/com.beecodeai.daemon.v6',
      'remove-system-plist',
      'remove-legacy-plist',
      'remove-system-artifacts',
    ])
  })

  it('does not stop or delete anything when uninstall provenance validation fails', async () => {
    let active = true
    let healthy = true
    const runLaunchctl = vi.fn(async () => {
      active = false
      healthy = false
    })
    const removePlist = vi.fn()
    const removeLegacyPlist = vi.fn()
    const removeInstallation = vi.fn()
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl,
        removePlist,
        validateUninstall: async () => {
          throw new Error('unknown canonical executable')
        },
        removeLegacyPlist,
        removeInstallation,
        readActive: async () => active,
        readHealth: async () => healthy,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.uninstall()).rejects.toThrow(/unknown canonical executable/)
    expect(runLaunchctl).not.toHaveBeenCalled()
    expect(removePlist).not.toHaveBeenCalled()
    expect(removeLegacyPlist).not.toHaveBeenCalled()
    expect(removeInstallation).not.toHaveBeenCalled()
  })

  it('fails install when bootstrap does not produce an active LaunchDaemon', async () => {
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async () => undefined,
        removePlist: async () => undefined,
        readActive: async () => false,
        wait: async () => undefined,
        waitAttempts: 2,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/did not start/)
  })

  it('waits for health and Server registration before reporting start success', async () => {
    let active = false
    let healthChecks = 0
    let registerChecks = 0
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async () => {
          active = true
        },
        removePlist: async () => undefined,
        readActive: async () => active,
        readHealth: async () => ++healthChecks >= 2,
        readRegistered: async () => ++registerChecks >= 3,
        wait: async () => undefined,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.start()).resolves.toMatchObject({ active: true })
    expect(healthChecks).toBe(4)
    expect(registerChecks).toBe(3)
  })

  it('fails stop when an unloaded orphan still owns local health', async () => {
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async () => undefined,
        removePlist: async () => undefined,
        readActive: async () => false,
        readHealth: async () => true,
        wait: async () => undefined,
        waitAttempts: 2,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.stop()).rejects.toThrow(/did not stop/)
  })
  it('reloads the previous job when system startup fails and rollback restores the definition', async () => {
    const calls: string[] = []
    let active = true
    let bootstrapCalls = 0
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        readPlist: async () => '<old-plist/>',
        writePlist: async () => calls.push('write'),
        restorePlist: async (content) => calls.push(`restore:${content ?? 'absent'}`),
        restoreConfiguration: async () => calls.push('restore-config'),
        runLaunchctl: async (args) => {
          calls.push(args.join(' '))
          if (args[0] === 'bootout') active = false
          if (args[0] === 'bootstrap') {
            bootstrapCalls += 1
            if (bootstrapCalls === 1) throw new Error('bootstrap failed')
            active = true
          }
        },
        removePlist: async () => undefined,
        readActive: async () => active,
        wait: async () => undefined,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install()).rejects.toThrow(/bootstrap failed/)

    expect(calls).toEqual([
      'sign',
      'write',
      'bootout system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'enable system/com.beecodeai.daemon.v6',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
      'restore:<old-plist/>',
      'restore-config',
      'enable system/com.beecodeai.daemon.v6',
      'bootstrap system /Library/LaunchDaemons/com.beecodeai.daemon.v6.plist',
    ])
  })

  it('restores the previous definition when install start:false fails to stop the previous job', async () => {
    const calls: string[] = []
    const active = true
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
        uid: 501,
        gid: 20,
        user: 'alice',
        group: 'staff',
        shell: '/bin/zsh',
      },
      {
        ensureSignature: async () => calls.push('sign'),
        readPlist: async () => '<old-plist/>',
        writePlist: async () => calls.push('write'),
        restorePlist: async (content) => calls.push(`restore:${content ?? 'absent'}`),
        restoreConfiguration: async () => calls.push('restore-config'),
        runLaunchctl: async (args) => calls.push(args.join(' ')),
        removePlist: async () => undefined,
        readActive: async () => active,
        wait: async () => undefined,
        waitAttempts: 2,
        tailLogs: async () => undefined,
      },
      'v6',
    )

    await expect(service.install({ start: false })).rejects.toThrow(/did not stop within/)

    expect(calls).toContain('restore:<old-plist/>')
    expect(calls).not.toContain('disable system/com.beecodeai.daemon.v6')
  })
})

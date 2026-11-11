import { describe, expect, it } from 'vitest'
import { LinuxDaemonService, resolveLinuxInstallTarget } from '../../src/cli/daemon-service-linux'

describe('Linux daemon service', () => {
  it('resolves the original sudo user and allows a direct root install', () => {
    expect(
      resolveLinuxInstallTarget(
        {},
        () => 'root:x:0:0:root:/root:/bin/bash',
        () => 'root:x:0:',
      ),
    ).toEqual({ user: 'root', group: 'root', uid: 0, gid: 0, home: '/root' })
    expect(() =>
      resolveLinuxInstallTarget(
        { SUDO_USER: 'ghost' },
        () => '',
        () => '',
      ),
    ).toThrow(/passwd/)

    expect(
      resolveLinuxInstallTarget(
        { SUDO_USER: 'alice' },
        () => 'alice:x:1001:1002::/home/alice:/bin/bash',
        () => 'developers:x:1002:',
      ),
    ).toEqual({
      user: 'alice',
      group: 'developers',
      uid: 1001,
      gid: 1002,
      home: '/home/alice',
    })
  })

  it('installs the unit and restarts before checking active state', async () => {
    const calls: string[] = []
    const service = new LinuxDaemonService(
      {
        user: 'alice',
        group: 'developers',
        uid: 1001,
        gid: 1002,
        home: '/home/alice',
      },
      {
        executablePath: '/usr/local/bin/beecodeai',
        deployment: 'v6',
        writeUnit: async (content) => {
          expect(content).toContain('User=alice')
          expect(content).toContain('ExecStart="/usr/local/bin/beecodeai" "daemon" "run"')
          expect(content).toContain('WorkingDirectory=/home/alice/.beecodeai-v6')
          calls.push('write')
        },
        runSystemctl: async (args) => {
          calls.push(args.join(' '))
        },
        runSudo: async () => undefined,
        removeUnit: async () => undefined,
        readActive: async () => true,
        runJournalctl: async () => undefined,
      },
    )

    await expect(service.install()).resolves.toMatchObject({ active: true })
    expect(calls).toEqual([
      'write',
      'daemon-reload',
      'enable beecodeai-daemon-v6',
      'restart beecodeai-daemon-v6',
    ])
  })

  it('installs the unit disabled and stopped while waiting for configuration', async () => {
    const calls: string[] = []
    const service = new LinuxDaemonService(
      {
        user: 'alice',
        group: 'developers',
        uid: 1001,
        gid: 1002,
        home: '/home/alice',
      },
      {
        executablePath: '/usr/local/bin/beecodeai',
        deployment: 'v6',
        writeUnit: async () => calls.push('write'),
        runSystemctl: async (args) => calls.push(args.join(' ')),
        runSudo: async () => undefined,
        removeUnit: async () => undefined,
        readActive: async () => false,
        runJournalctl: async () => undefined,
      },
    )

    await expect(service.install({ start: false })).resolves.toEqual({
      service: 'beecodeai-daemon-v6',
      active: false,
    })
    expect(calls).toEqual(['write', 'daemon-reload', 'disable --now beecodeai-daemon-v6'])
  })

  it('adds install guidance when lifecycle commands cannot reach the service', async () => {
    const service = new LinuxDaemonService(undefined, {
      executablePath: '/usr/local/bin/beecodeai',
      deployment: 'v6',
      writeUnit: async () => undefined,
      runSystemctl: async () => undefined,
      runSudo: async () => {
        throw new Error('Unit beecodeai-daemon-v6.service not found')
      },
      removeUnit: async () => undefined,
      readActive: async () => false,
      runJournalctl: async () => undefined,
    })

    await expect(service.start()).rejects.toThrow(/请先执行 beecodeai daemon install/)
  })

  it('uninstalls the unit and skips disable when the unit file is already gone', async () => {
    const calls: string[] = []
    const service = new LinuxDaemonService(undefined, {
      executablePath: '/usr/local/bin/beecodeai',
      deployment: 'v6',
      writeUnit: async () => undefined,
      runSystemctl: async () => undefined,
      runSudo: async (args) => {
        calls.push(args.join(' '))
      },
      removeUnit: async () => {
        calls.push('remove')
      },
      readActive: async () => false,
      runJournalctl: async () => undefined,
      unitExists: async () => true,
    })

    await expect(service.uninstall()).resolves.toEqual({
      service: 'beecodeai-daemon-v6',
      active: false,
    })
    expect(calls).toEqual([
      'systemctl disable --now beecodeai-daemon-v6',
      'remove',
      'systemctl daemon-reload',
    ])
  })

  it('uninstalls idempotently when the unit file no longer exists', async () => {
    const calls: string[] = []
    const service = new LinuxDaemonService(undefined, {
      executablePath: '/usr/local/bin/beecodeai',
      deployment: 'v6',
      writeUnit: async () => undefined,
      runSystemctl: async () => undefined,
      runSudo: async (args) => {
        calls.push(args.join(' '))
      },
      removeUnit: async () => {
        calls.push('remove')
      },
      readActive: async () => false,
      runJournalctl: async () => undefined,
      unitExists: async () => false,
    })

    await expect(service.uninstall()).resolves.toEqual({
      service: 'beecodeai-daemon-v6',
      active: false,
    })
    expect(calls).toEqual(['remove', 'systemctl daemon-reload'])
  })
})

import { describe, expect, it, vi } from 'vitest'
import { MacOSDaemonService } from '../../src/cli/daemon-service-macos'

describe('macOS daemon service', () => {
  it('signs and verifies before writing or bootstrapping the LaunchAgent', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.local/bin/beecodeai',
        uid: 501,
      },
      {
        ensureSignature: async () => calls.push('sign'),
        writePlist: async () => calls.push('write'),
        runLaunchctl: async (args) => calls.push(args.join(' ')),
        removePlist: async () => undefined,
        readActive: async () => true,
        tailLogs: async () => undefined,
      },
    )

    await service.install()
    expect(calls).toEqual([
      'sign',
      'write',
      'bootout gui/501 /Users/alice/Library/LaunchAgents/com.beecodeai.daemon.v6.plist',
      'bootstrap gui/501 /Users/alice/Library/LaunchAgents/com.beecodeai.daemon.v6.plist',
    ])
  })

  it('does not write or bootstrap when signing fails', async () => {
    const writePlist = vi.fn()
    const runLaunchctl = vi.fn()
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.local/bin/beecodeai',
        uid: 501,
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
    )

    await expect(service.install()).rejects.toThrow('codesign failed')
    expect(writePlist).not.toHaveBeenCalled()
    expect(runLaunchctl).not.toHaveBeenCalled()
  })

  it('writes the LaunchAgent but leaves it unloaded while waiting for configuration', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.local/bin/beecodeai',
        uid: 501,
      },
      {
        ensureSignature: async () => calls.push('sign'),
        writePlist: async () => calls.push('write'),
        runLaunchctl: async (args) => calls.push(args.join(' ')),
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
    )

    await expect(service.install({ start: false })).resolves.toEqual({
      service: 'com.beecodeai.daemon.v6',
      active: false,
    })
    expect(calls).toEqual([
      'sign',
      'write',
      'bootout gui/501 /Users/alice/Library/LaunchAgents/com.beecodeai.daemon.v6.plist',
    ])
  })

  it('restarts with bounded bootout then bootstrap', async () => {
    const calls: string[] = []
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.local/bin/beecodeai',
        uid: 501,
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async (args) => calls.push(args[0] ?? ''),
        removePlist: async () => undefined,
        readActive: async () => true,
        tailLogs: async () => undefined,
      },
    )

    await service.restart()
    expect(calls).toEqual(['bootout', 'bootstrap'])
  })

  it('fails install when bootstrap does not produce an active LaunchAgent', async () => {
    const service = new MacOSDaemonService(
      {
        home: '/Users/alice',
        executablePath: '/Users/alice/.local/bin/beecodeai',
        uid: 501,
      },
      {
        ensureSignature: async () => undefined,
        writePlist: async () => undefined,
        runLaunchctl: async () => undefined,
        removePlist: async () => undefined,
        readActive: async () => false,
        tailLogs: async () => undefined,
      },
    )

    await expect(service.install()).rejects.toThrow(/did not start/)
  })
})

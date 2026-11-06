import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli/run-cli'

const fsState = vi.hoisted(() => ({
  ownerExists: false,
  daemonPlistExists: true,
  removedPaths: [] as string[],
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn((command: string, args: string[]) => {
    if (command === 'plutil') return 'kk\n'
    if (command === 'launchctl' && args[0] === 'print') throw new Error('service not loaded')
    if ((command === 'sudo' && args[0] === 'rm') || command === 'rm') {
      const paths = command === 'rm' ? (args.slice(1) as string[]) : (args.slice(2) as string[])
      fsState.removedPaths.push(...paths)
      for (const path of paths) {
        if (path.endsWith('com.beecodeai.daemon.v6.plist')) fsState.daemonPlistExists = false
        if (path.endsWith('/install-owner')) fsState.ownerExists = false
      }
      return ''
    }
    return ''
  }),
  spawnSync: vi.fn(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
      const value = String(path)
      if (value.endsWith('/install-owner')) return fsState.ownerExists
      if (value.endsWith('com.beecodeai.daemon.v6.plist')) return fsState.daemonPlistExists
      if (value.endsWith('daemon.runtime.json')) return false
      if (value.endsWith('com.beecodeai.desktop.v6.plist')) return true
      return actual.existsSync(path)
    },
    lstatSync: (() => ({ isFile: () => true, isSymbolicLink: () => false })) as never,
  }
})

vi.mock('../../src/services/self-invocation', () => ({
  resolveSelfInvocation: () => ({
    executable: '/Users/user/.beecodeai-v6/bin/beecodeai',
    argsPrefix: [],
  }),
}))

// 保留真实 MacOSDaemonService 与 macOSInstallService 工厂，只替换账号解析与 host 卸载。
vi.mock('../../src/cli/daemon-service-macos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/daemon-service-macos')>()
  return {
    ...actual,
    readMacOSAccount: (user: string) => ({
      user,
      group: 'staff',
      uid: 501,
      gid: 20,
      home: '/Users/user',
      shell: '/bin/zsh',
    }),
  }
})

vi.mock('../../src/cli/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/desktop')>()
  return {
    ...actual,
    MacOSDesktopService: class {
      uninstall = async () => undefined
      ensureActive = async () => true
    },
  }
})

beforeEach(() => {
  fsState.ownerExists = false
  fsState.daemonPlistExists = true
  fsState.removedPaths = []
})

describe('macOS daemon uninstall owner fallback', () => {
  it('removes the definition and binary when the owner marker is missing but the plist exists', async () => {
    const result = await runCli({
      argv: ['daemon', 'uninstall'],
      env: {},
      platform: 'darwin',
      fetch: async () => {
        throw new Error('unexpected fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stderr).not.toContain('owner changed')
    expect(fsState.removedPaths).toContain('/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist')
    expect(fsState.removedPaths).toContain('/Users/user/.beecodeai-v6/bin/beecodeai')
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli/run-cli'

const fsState = vi.hoisted(() => ({
  ownerExists: false,
  daemonPlistExists: true,
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn((command: string) => (command === 'plutil' ? 'kk\n' : '')),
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
      if (value.endsWith('com.beecodeai.host.v6.plist')) return false
      return actual.existsSync(path)
    },
  }
})

vi.mock('../../src/services/self-invocation', () => ({
  resolveSelfInvocation: () => ({
    executable: '/Users/user/.beecodeai-v6/bin/beecodeai',
    argsPrefix: [],
  }),
}))

const daemonMock = vi.hoisted(() => ({
  start: vi.fn(async () => ({ service: 'com.beecodeai.daemon.v6', active: true })),
  restart: vi.fn(async () => ({ service: 'com.beecodeai.daemon.v6', active: true })),
  uninstall: vi.fn(async () => ({ service: 'com.beecodeai.daemon.v6', active: false })),
}))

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
    MacOSDaemonService: class {
      start = daemonMock.start
      restart = daemonMock.restart
      uninstall = daemonMock.uninstall
    },
  }
})

const hostMock = vi.hoisted(() => ({
  ensureActive: vi.fn(async () => true),
  uninstall: vi.fn(async () => undefined),
}))

vi.mock('../../src/cli/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/host')>()
  return {
    ...actual,
    MacOSHostService: class {
      ensureActive = hostMock.ensureActive
      uninstall = hostMock.uninstall
    },
  }
})

async function runDarwin(argv: string[]) {
  return await runCli({
    argv,
    env: {},
    platform: 'darwin',
    fetch: async () => {
      throw new Error('unexpected fetch')
    },
  })
}

beforeEach(() => {
  fsState.ownerExists = false
  fsState.daemonPlistExists = true
  hostMock.ensureActive.mockReset()
  hostMock.ensureActive.mockResolvedValue(true)
  hostMock.uninstall.mockClear()
  daemonMock.start.mockClear()
  daemonMock.restart.mockClear()
  daemonMock.uninstall.mockClear()
})

describe('macOS daemon host lifecycle (CLI)', () => {
  it('daemon start exits 0 with a warning when the host LaunchDaemon cannot be bootstrapped', async () => {
    hostMock.ensureActive.mockRejectedValueOnce(
      new Error('Bootstrap failed: 5: Input/output error'),
    )

    const result = await runDarwin(['daemon', 'start'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('host LaunchDaemon 启动失败')
    expect(result.stderr).toContain('Bootstrap failed: 5')
    expect(result.stdout).toContain('服务已启动')
    expect(daemonMock.start).toHaveBeenCalledOnce()
  })

  it('daemon uninstall proceeds when the owner marker is missing but the daemon plist exists', async () => {
    fsState.ownerExists = false
    fsState.daemonPlistExists = true

    const result = await runDarwin(['daemon', 'uninstall'])

    expect(result.exitCode).toBe(0)
    expect(hostMock.uninstall).toHaveBeenCalledOnce()
    // owner 缺失时从 plist UserName 兜底 → 仍执行 daemon 定义卸载。
    expect(daemonMock.uninstall).toHaveBeenCalledOnce()
  })

  it('daemon uninstall skips daemon teardown when owner marker and daemon plist are both missing', async () => {
    fsState.ownerExists = false
    fsState.daemonPlistExists = false

    const result = await runDarwin(['daemon', 'uninstall'])

    expect(result.exitCode).toBe(0)
    expect(hostMock.uninstall).toHaveBeenCalledOnce()
    expect(daemonMock.uninstall).not.toHaveBeenCalled()
  })
})

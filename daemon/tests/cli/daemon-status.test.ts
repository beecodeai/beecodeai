import { execFileSync, execSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  enrichWindowsDaemonStatus,
  humanizeLinuxDaemonStatus,
  humanizeWindowsDaemonStatus,
} from '../../src/cli/commands/daemon-status-command'
import { resolveDesktopExecutable } from '../../src/cli/daemon-install-artifacts'
import { macosDaemonLogFiles } from '../../src/cli/daemon-platform-macos'
import { runWithJsonResponse } from './run-cli-test-helpers'

const desktopStatus = vi.hoisted(() => ({
  current: {
    deployment: 'v6',
    unit: 'beecodeai-desktop-v6.service',
    timer: 'beecodeai-desktop-v6.timer',
    timerActive: true as boolean | null,
    serviceActive: false as boolean | null,
    binaryBuildId: 'build-desktop-9' as string | null,
    lastError: 'download failed: HTTP 404' as string | null,
  },
}))

const daemonBinaryStatus = vi.hoisted(() => ({
  current: {
    installedBuildId: 'build-daemon-1' as string | null,
    upgradePending: false,
  },
}))

vi.mock('node:child_process', () => ({ execSync: vi.fn(), execFileSync: vi.fn() }))
vi.mock('../../src/cli/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/desktop')>()
  return {
    ...actual,
    readDesktopStatus: () => desktopStatus.current,
    readDaemonBinaryStatus: () => daemonBinaryStatus.current,
  }
})

const runtimeState = vi.hoisted(() => ({
  current: null as {
    port: number
    instanceId: string
    pid: number
    buildId: string
    startedAt: number
  } | null,
}))
vi.mock('../../src/cli/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared')>()
  return { ...actual, readDeploymentRuntimeState: () => runtimeState.current }
})

// daemon status 从二进制路径识别部署；测试用显式 mock 指向 v6 部署。
vi.mock('../../src/services/self-invocation', () => ({
  resolveSelfInvocation: () => ({
    executable: '/home/alice/.beecodeai-v6/bin/beecodeai',
    argsPrefix: [],
  }),
}))

function mockSystemdActive(active: boolean): void {
  vi.mocked(execSync).mockImplementation((command: string) => {
    if (command.startsWith('systemctl is-active')) {
      return `${active ? 'active' : 'inactive'}\n` as never
    }
    throw new Error(`unexpected ${command}`)
  })
}

describe('daemon status', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    runtimeState.current = null
  })

  it('preserves the saved Windows configuration in the status contract', () => {
    expect(
      enrichWindowsDaemonStatus(
        { service: 'BeeCodeAI Daemon v6', health: true },
        { valid: true, config: { computerId: 56006, serverUrl: 'http://127.0.0.1:10003' } },
        { registered: false },
      ),
    ).toEqual({
      service: 'BeeCodeAI Daemon v6',
      health: true,
      configured: true,
      serverUrl: 'http://127.0.0.1:10003',
      computerId: 56006,
      registered: false,
    })
  })

  it('queries the explicit --port', async () => {
    mockSystemdActive(true)
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status', '--port', '9688'],
      { buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:9688/api/daemon/status')
    expect(result.stdout).toContain('构建: build-1')
  })

  it('uses the published runtime state port when no --port is given', async () => {
    mockSystemdActive(true)
    runtimeState.current = { port: 43210, instanceId: 'inst-1', pid: 1, buildId: 'b', startedAt: 0 }
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      { instanceId: 'inst-1', buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:43210/api/daemon/status')
    expect(result.stdout).toContain('端口: 43210')
    expect(result.stdout).toContain('构建: build-1')
  })

  it('explicit --port wins over a stale runtime state file', async () => {
    mockSystemdActive(true)
    runtimeState.current = {
      port: 43210,
      instanceId: 'inst-current',
      pid: 1,
      buildId: 'b',
      startedAt: 0,
    }
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status', '--port', '45555'],
      { instanceId: 'inst-old', buildId: 'build-explicit', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:45555/api/daemon/status')
    expect(result.stdout).toContain('构建: build-explicit')
    expect(result.stdout).not.toContain('运行端口已过期')
  })

  it('reports a stale published port instead of a wrong daemon', async () => {
    mockSystemdActive(true)
    runtimeState.current = {
      port: 43210,
      instanceId: 'inst-current',
      pid: 1,
      buildId: 'b',
      startedAt: 0,
    }
    const { result } = await runWithJsonResponse(
      ['daemon', 'status'],
      { instanceId: 'inst-old', buildId: 'build-old' },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(result.stdout).toContain('运行端口已过期')
    expect(result.stdout).not.toContain('构建: build-old')
  })

  it('does not probe when no runtime state is published', async () => {
    mockSystemdActive(true)
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      {},
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(requests).toEqual([])
    expect(result.stdout).toContain('运行端口未发布')
  })

  it('does not query when daemon is not active', async () => {
    mockSystemdActive(false)
    const { result, requests } = await runWithJsonResponse(['daemon', 'status'], {})

    expect(result.exitCode).toBe(0)
    expect(requests).toEqual([])
  })
})

describe('daemon status desktop section', () => {
  it('renders desktop online, version and last error from readDesktopStatus', async () => {
    mockSystemdActive(true)
    desktopStatus.current = {
      deployment: 'v6',
      unit: 'beecodeai-desktop-v6.service',
      timer: 'beecodeai-desktop-v6.timer',
      timerActive: true,
      serviceActive: false,
      binaryBuildId: 'build-desktop-9',
      lastError: 'download failed: HTTP 404',
    }
    daemonBinaryStatus.current = { installedBuildId: 'build-daemon-1', upgradePending: false }

    const { result } = await runWithJsonResponse(
      ['daemon', 'status', '--json'],
      { buildId: 'build-1', sdkVersion: 'test', activeQueries: 0 },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    const data = JSON.parse(result.stdout) as {
      desktop: Record<string, unknown>
      daemonBinary: Record<string, unknown>
    }
    expect(data.desktop).toMatchObject({
      timerActive: true,
      binaryBuildId: 'build-desktop-9',
      lastError: 'download failed: HTTP 404',
    })
    expect(data.desktop).not.toHaveProperty('installedBuildId')
    expect(data.desktop).not.toHaveProperty('upgradePending')
    expect(data.daemonBinary).toEqual({
      installedBuildId: 'build-daemon-1',
      upgradePending: false,
    })
    expect(humanizeLinuxDaemonStatus(data)).toEqual(
      expect.arrayContaining([
        '桌面端: 在线',
        '桌面端版本: build-desktop-9',
        '桌面端最近错误: download failed: HTTP 404',
      ]),
    )
  })

  it('renders desktop offline with no error when the desktop reports none', async () => {
    mockSystemdActive(true)
    desktopStatus.current = {
      deployment: 'v6',
      unit: 'beecodeai-desktop-v6.service',
      timer: 'beecodeai-desktop-v6.timer',
      timerActive: false,
      serviceActive: false,
      binaryBuildId: null,
      lastError: null,
    }
    daemonBinaryStatus.current = { installedBuildId: 'build-daemon-1', upgradePending: true }

    const { result } = await runWithJsonResponse(
      ['daemon', 'status'],
      {},
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    expect(result.stdout).toContain('桌面端: 离线')
    expect(result.stdout).toContain('接入器: 升级进行中')
    expect(result.stdout).not.toContain('桌面端版本')
    expect(result.stdout).not.toContain('桌面端最近错误')
  })
})

describe('daemon status (android host build)', () => {
  const dataRoots: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of dataRoots) rmSync(dir, { recursive: true, force: true })
    dataRoots.length = 0
  })

  /** Android 数据根由宿主注入 BEECODEAI_DIR；getBeecodeaiDir() 读的是进程环境。 */
  function prepareDataRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'bcai-android-'))
    dataRoots.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    return dir
  }

  function publishRuntimeState(dir: string, port: number, instanceId: string): void {
    writeFileSync(
      join(dir, 'daemon.runtime.json'),
      JSON.stringify({ port, instanceId, pid: 7, buildId: 'build-android', startedAt: 0 }),
    )
  }

  const androidStatusBody = {
    instanceId: 'inst-1',
    buildId: 'build-android',
    sdkVersion: '0.3.241',
    activeQueries: 0,
    computerControl: { register: { state: 'registered' } },
  }

  it('reports the running daemon from the published runtime state', async () => {
    const dir = prepareDataRoot()
    publishRuntimeState(dir, 43210, 'inst-1')
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      androidStatusBody,
      { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:43210/api/daemon/status')
    expect(result.stdout).toContain('接入器: 运行中')
    expect(result.stdout).toContain('端口: 43210')
    expect(result.stdout).toContain('构建: build-android')
    expect(result.stdout).toContain('SDK 版本: 0.3.241')
    expect(result.stdout).toContain('注册: 已注册')
    expect(result.exitCode).toBe(0)
  })

  it('keeps the json contract of the local daemon status endpoint', async () => {
    const dir = prepareDataRoot()
    publishRuntimeState(dir, 43210, 'inst-1')
    const { result } = await runWithJsonResponse(
      ['daemon', 'status', '--json'],
      androidStatusBody,
      { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
    )

    const data = JSON.parse(result.stdout) as {
      active: boolean
      port: number
      buildId: string
      computerControl: { register: { state: string } }
    }
    expect(data).toMatchObject({
      active: true,
      port: 43210,
      buildId: 'build-android',
      computerControl: { register: { state: 'registered' } },
    })
  })

  it('reports a missing runtime state without probing', async () => {
    prepareDataRoot()
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status'],
      {},
      { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
    )

    expect(requests).toEqual([])
    expect(result.stdout).toContain('接入器: 未运行')
    expect(result.stdout).toContain('运行端口未发布')
    expect(result.exitCode).toBe(0)
  })

  it('honours an explicit --port and ignores the published file', async () => {
    const dir = prepareDataRoot()
    publishRuntimeState(dir, 43210, 'inst-current')
    const { result, requests } = await runWithJsonResponse(
      ['daemon', 'status', '--port', '45555'],
      { instanceId: 'inst-old', buildId: 'build-explicit' },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
    )

    expect(requests[0].request.url).toBe('http://127.0.0.1:45555/api/daemon/status')
    expect(result.stdout).toContain('构建: build-explicit')
    expect(result.stdout).not.toContain('运行端口已过期')
  })

  it('reports a stale published port instead of a wrong daemon', async () => {
    const dir = prepareDataRoot()
    publishRuntimeState(dir, 43210, 'inst-current')
    const { result } = await runWithJsonResponse(
      ['daemon', 'status'],
      { instanceId: 'inst-old', buildId: 'build-old' },
      { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
    )

    expect(result.stdout).toContain('运行端口已过期')
    expect(result.stdout).not.toContain('构建: build-old')
  })

  it.each(['install', 'uninstall', 'start', 'stop', 'restart', 'logs'])(
    'rejects the %s command with a client-hosted hint',
    async (command) => {
      const { result } = await runWithJsonResponse(
        ['daemon', command],
        {},
        { env: { BEECODEAI_SESSION_CONTEXT: undefined }, platform: 'android' },
      )

      expect(result.stderr).toContain('Android 主机版由客户端托管接入器')
      expect(result.stderr).toContain('beecodeai daemon status')
      expect(result.stderr).not.toContain('~/.beecodeai-')
      expect(result.exitCode).toBe(1)
    },
  )
})

describe('daemon logs host tailing', () => {
  it('tails both the daemon and host systemd units', async () => {
    const execFile = vi.mocked(execFileSync)
    execFile.mockImplementation(() => '' as never)

    await runWithJsonResponse(
      ['daemon', 'logs', '-n', '20'],
      {},
      { env: { BEECODEAI_SESSION_CONTEXT: undefined } },
    )

    const journalctlCall = execFile.mock.calls.find(([command]) => command === 'journalctl')
    expect(journalctlCall).toBeTruthy()
    const args = journalctlCall?.[1] as string[]
    expect(args).toContain('-u')
    expect(args).toContain('beecodeai-daemon-v6')
    expect(args).toContain('beecodeai-desktop-v6.service')
    expect(args.slice(args.indexOf('-n'))).toContain('20')
  })
})

describe('macosDaemonLogFiles', () => {
  it('includes the host stderr log so failure reasons are visible', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcai-logs-'))
    try {
      writeFileSync(join(dir, 'beecodeai-daemon-v6.out.log'), 'daemon\n')
      writeFileSync(join(dir, 'beecodeai-desktop-v6.out.log'), 'host out\n')
      writeFileSync(join(dir, 'beecodeai-desktop-v6.err.log'), 'download failed: HTTP 404\n')
      expect(macosDaemonLogFiles({ logsDir: dir, deployment: 'v6' })).toEqual([
        join(dir, 'beecodeai-daemon-v6.out.log'),
        join(dir, 'beecodeai-desktop-v6.out.log'),
        join(dir, 'beecodeai-desktop-v6.err.log'),
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the daemon log when no logs exist yet', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bcai-logs-'))
    try {
      expect(macosDaemonLogFiles({ logsDir: dir, deployment: 'v6' })).toEqual([
        join(dir, 'beecodeai-daemon-v6.out.log'),
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('resolveDesktopExecutable', () => {
  const base = {
    selfExecutable: '/tmp/pkg/beecodeai',
    deployment: 'v6',
    buildId: 'build-1',
  }
  const existsNone = () => false

  it('prefers --desktop-executable and resolves it to an absolute path', () => {
    expect(
      resolveDesktopExecutable({
        ...base,
        explicit: './host/beecodeai-desktop',
        exists: existsNone,
        readDesktopBuildId: () => null,
      }),
    ).toEqual({ executable: resolve('./host/beecodeai-desktop'), source: 'desktop-executable' })
  })

  it('uses BEECODEAI_DESKTOP_BINARY when no explicit option is set', () => {
    expect(
      resolveDesktopExecutable({
        ...base,
        envValue: '/opt/host/beecodeai-desktop',
        exists: existsNone,
        readDesktopBuildId: () => null,
      }),
    ).toEqual({ executable: '/opt/host/beecodeai-desktop', source: 'env' })
  })

  it('uses the adjacent beecodeai-desktop when present', () => {
    expect(
      resolveDesktopExecutable({
        ...base,
        exists: (path) => path === '/tmp/pkg/beecodeai-desktop',
        readDesktopBuildId: () => null,
      }),
    ).toEqual({ executable: '/tmp/pkg/beecodeai-desktop', source: 'adjacent' })
  })

  it('reuses the installed libexec copy only when version matches the daemon', () => {
    expect(
      resolveDesktopExecutable({
        ...base,
        exists: (path) => path === '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
        readDesktopBuildId: (path) =>
          path === '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop' ? 'build-1' : null,
      }),
    ).toEqual({
      executable: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      source: 'installed',
    })
  })

  it('rejects an installed old copy that does not support version', () => {
    expect(() =>
      resolveDesktopExecutable({
        ...base,
        exists: (path) => path === '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
        readDesktopBuildId: () => null,
      }),
    ).toThrow(/无法解析桌面端二进制/)
  })

  it('rejects an installed copy built from a different build id', () => {
    expect(() =>
      resolveDesktopExecutable({
        ...base,
        exists: (path) => path === '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
        readDesktopBuildId: () => 'build-2',
      }),
    ).toThrow(/无法解析桌面端二进制/)
  })

  it('does not silently match a null daemon build id', () => {
    expect(() =>
      resolveDesktopExecutable({
        ...base,
        buildId: null,
        exists: (path) => path === '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
        readDesktopBuildId: () => null,
      }),
    ).toThrow(/无法解析桌面端二进制/)
  })
})

describe('humanizeWindowsDaemonStatus', () => {
  it('maps task state to desktop online, buildId to installed version and points at the shared log', () => {
    const lines = humanizeWindowsDaemonStatus({
      service: 'BeeCodeAI Daemon v6',
      active: true,
      taskState: 'Running',
      health: true,
      registered: true,
      buildId: 'build-7',
    })
    expect(lines).toContain('桌面端: 在线（Windows 计划任务）')
    expect(lines).toContain('构建: build-7')
    expect(lines).toContain('错误来源: logs/daemon.log（接入器）与 logs/desktop.log（桌面端）')
  })

  it('reports desktop offline when the scheduled task is not running', () => {
    const lines = humanizeWindowsDaemonStatus({
      service: 'BeeCodeAI Daemon v6',
      active: false,
      taskState: 'Ready',
    })
    expect(lines).toContain('桌面端: 离线（Windows 计划任务）')
    expect(lines).toContain('构建: 未知')
  })
})

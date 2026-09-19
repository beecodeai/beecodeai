import { describe, expect, it, vi } from 'vitest'
import {
  createWindowsDaemonService,
  generateWindowsFirewallEnsureScript,
  generateWindowsFirewallRemoveScript,
  generateWindowsInstallationProcessIdsScript,
  generateWindowsTaskScript,
  generateWindowsTaskStateScript,
  WindowsDaemonService,
  windowsDaemonReadyForInstall,
  windowsTaskName,
} from '../../src/cli/daemon-service-windows'

const WINDOWS_TASK_NAME = windowsTaskName('v6')

const runtimeState = vi.hoisted(() => ({
  current: null as {
    port: number
    instanceId: string
    pid: number
    buildId: string
    startedAt: number
  } | null,
}))
vi.mock('../../src/daemon-runtime-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/daemon-runtime-state')>()
  return { ...actual, readDaemonRuntimeState: () => runtimeState.current }
})

describe('Windows daemon scheduled task service', () => {
  it('accepts local health while Server registration is retrying', () => {
    expect(
      windowsDaemonReadyForInstall({
        status: 'ok',
        computerControl: { register: { state: 'retrying' } },
      }),
    ).toBe(true)
  })

  it('generates a current-user logon task that preserves the daemon executable environment', () => {
    const script = generateWindowsTaskScript({
      executablePath: 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI\\bin\\beecodeai.exe',
      hostExecutablePath: 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI',
      logPath: 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI\\logs\\daemon.log',
      taskName: WINDOWS_TASK_NAME,
    })

    expect(script).toContain('New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME')
    expect(script).toContain('New-ScheduledTaskSettingsSet -StartWhenAvailable')
    expect(script).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)')
    expect(script).toContain('Register-ScheduledTask')
    expect(script).toContain(
      "-Execute 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI\\beecodeai-desktop.exe'",
    )
    expect(script).toContain("-Argument '--daemon-host'")
    expect(script).not.toContain('BUN_FEATURE_FLAG_NO_ORPHANS')
  })

  it('detects an absent task without matching localized PowerShell error text', () => {
    const script = generateWindowsTaskStateScript(WINDOWS_TASK_NAME)

    expect(script).toContain('Get-ScheduledTask -ErrorAction Stop')
    expect(script).toContain(`Where-Object { $_.TaskName -eq '${WINDOWS_TASK_NAME}' }`)
    expect(script).toContain("if ($task) { $task.State } else { 'Absent' }")
    expect(script).not.toContain('SilentlyContinue')
    expect(script).not.toContain('Exception.Message')
  })

  it('runs lifecycle operations through the scheduled-task backend', async () => {
    const runPowerShell = vi.fn(async () => '')
    const readTaskState = vi
      .fn<() => Promise<'Ready' | 'Absent'>>()
      .mockResolvedValueOnce('Ready')
      .mockResolvedValueOnce('Ready')
      .mockResolvedValueOnce('Ready')
      .mockResolvedValueOnce('Ready')
      .mockResolvedValueOnce('Ready')
      .mockResolvedValue('Absent')
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState,
      readHealth: vi.fn(async () => false),
    })

    await expect(service.start()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })
    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
    await expect(service.restart()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })
    await expect(service.uninstall()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(runPowerShell).toHaveBeenCalled()
    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).not.toContain(
      'Get-CimInstance Win32_Process',
    )
  })

  it('enables and starts the daemon host task through the Scheduler API', async () => {
    const runPowerShell = vi.fn(async () => '')
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.start()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })
    expect(runPowerShell).toHaveBeenCalledWith(expect.stringContaining('Start-ScheduledTask'))
    expect(runPowerShell.mock.calls.at(-1)?.[0]).toContain('Enable-ScheduledTask')
  })

  it('restarts and re-enables an installed task', async () => {
    const runPowerShell = vi.fn(async () => '')
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.restart()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })

    const startScript = runPowerShell.mock.calls.at(-1)?.[0] ?? ''
    expect(startScript).toContain('Start-ScheduledTask')
    expect(startScript).toContain('Enable-ScheduledTask')
  })

  it('installs the task disabled while waiting for configuration', async () => {
    const runPowerShell = vi.fn(async () => '')
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.install({ start: false })).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).toContain(
      'Disable-ScheduledTask',
    )
  })

  it('restarts an existing task without re-registering it', async () => {
    const runPowerShell = vi.fn(async () => '')
    let healthChecks = 0
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => healthChecks++ > 0),
    })

    await expect(service.install()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })

    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).not.toContain(
      'Register-ScheduledTask',
    )
  })

  it('reports task and health state separately', async () => {
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.status()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
      mode: 'scheduled-task',
      enabled: true,
      taskState: 'Ready',
      health: false,
      registered: false,
    })
  })

  it('requires registration as well as local health before reporting active', async () => {
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Running'),
      readHealth: vi.fn(async () => true),
      readRegistered: vi.fn(async () => false),
    })

    await expect(service.status()).resolves.toMatchObject({
      active: false,
      health: true,
      registered: false,
    })
  })

  it('waits for the frozen installation process set to disappear before stopping', async () => {
    const runPowerShell = vi.fn(async () => '')
    const readProcessIds = vi
      .fn<() => Promise<number[]>>()
      .mockResolvedValueOnce([101, 102])
      .mockResolvedValueOnce([102])
      .mockResolvedValue([])
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
      readRegistered: vi.fn(async () => false),
      readInstallationProcessIds: readProcessIds,
    })

    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
  })

  it('allows the native host enough time to finish a graceful stop', async () => {
    const runPowerShell = vi.fn(async () => '')
    const readProcessIds = vi
      .fn<() => Promise<number[]>>()
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([101])
      .mockResolvedValueOnce([])
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
      readInstallationProcessIds: readProcessIds,
    })

    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
  })

  it('can restore a previously disabled task after a failed install', async () => {
    const runPowerShell = vi.fn(async () => '')
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Disabled'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.disable()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
    expect(runPowerShell).toHaveBeenCalledWith(expect.stringContaining('Disable-ScheduledTask'))
  })

  it('probes the published runtime port for health', async () => {
    runtimeState.current = { port: 43999, instanceId: 'inst-1', pid: 1, buildId: 'b', startedAt: 0 }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'ok', instanceId: 'inst-1' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const service = createWindowsDaemonService('C:\\BeeCodeAI-v6', 'C:\\Users\\alice', 'v6')

      await service.status()

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:43999/api/daemon/status',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
    } finally {
      runtimeState.current = null
      vi.unstubAllGlobals()
    }
  })

  it('does not probe when no runtime state is published', async () => {
    runtimeState.current = null
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const service = createWindowsDaemonService('C:\\BeeCodeAI-v6', 'C:\\Users\\alice', 'v6')

      const status = await service.status()

      expect(fetchMock).not.toHaveBeenCalled()
      expect(status.health).toBe(false)
      expect(status.registered).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('installs a new task with firewall and deployment marker, then cleans them up', async () => {
    const runPowerShell = vi.fn(async () => '')
    const ensureFirewallRule = vi.fn(async () => {})
    const removeFirewallRules = vi.fn(async () => {})
    const writeDeploymentMarker = vi.fn(async () => {})
    const removeDeploymentMarker = vi.fn(async () => {})
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
      hostExecutablePath: 'C:/BeeCodeAI/beecodeai-desktop.exe',
      workingDirectory: 'C:/BeeCodeAI',
      logPath: 'C:/BeeCodeAI/logs/daemon.log',
      runPowerShell,
      readTaskState: vi.fn(async () => 'Absent'),
      readHealth: vi.fn(async () => true),
      ensureFirewallRule,
      removeFirewallRules,
      writeDeploymentMarker,
      removeDeploymentMarker,
    })

    await expect(service.install({ manageFirewall: true })).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: true,
    })
    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).toContain(
      'Register-ScheduledTask',
    )
    expect(writeDeploymentMarker).toHaveBeenCalledOnce()
    expect(ensureFirewallRule).toHaveBeenCalledOnce()

    await expect(service.uninstall()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(removeFirewallRules).toHaveBeenCalledOnce()
    expect(removeDeploymentMarker).toHaveBeenCalledOnce()
  })

  it('does not touch the firewall unless the installer asks for it', async () => {
    const ensureFirewallRule = vi.fn(async () => {})
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
      hostExecutablePath: 'C:/BeeCodeAI/beecodeai-desktop.exe',
      workingDirectory: 'C:/BeeCodeAI',
      logPath: 'C:/BeeCodeAI/logs/daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Absent'),
      readHealth: vi.fn(async () => true),
      ensureFirewallRule,
    })

    await service.install()

    expect(ensureFirewallRule).not.toHaveBeenCalled()
  })

  it('does not wait for health when installing the task disabled', async () => {
    const readHealth = vi.fn(async () => false)
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
      hostExecutablePath: 'C:/BeeCodeAI/beecodeai-desktop.exe',
      workingDirectory: 'C:/BeeCodeAI',
      logPath: 'C:/BeeCodeAI/logs/daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Absent'),
      readHealth,
    })

    await expect(service.install({ start: false })).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(readHealth).not.toHaveBeenCalled()
  })

  it('fails the install when the daemon never becomes healthy', async () => {
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
      hostExecutablePath: 'C:/BeeCodeAI/beecodeai-desktop.exe',
      workingDirectory: 'C:/BeeCodeAI',
      logPath: 'C:/BeeCodeAI/logs/daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    await expect(service.waitForHealth(0)).rejects.toThrow('did not become healthy')
  })

  it('generates a program-level firewall rule that migrates fixed ports', () => {
    const script = generateWindowsFirewallEnsureScript({
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
      deployment: 'v6',
    })

    expect(script).toContain('New-NetFirewallRule')
    expect(script).toContain('Direction Inbound')
    expect(script).toContain('Protocol TCP')
    expect(script).toContain('Action Allow')
    expect(script).toContain('Set-NetFirewallPortFilter -LocalPort Any')
    expect(script).toContain('BeeCodeAI-v6-Daemon-Inbound-TCP')
  })

  it('generates an idempotent firewall removal script', () => {
    const script = generateWindowsFirewallRemoveScript({
      executablePath: 'C:/BeeCodeAI/beecodeai.exe',
    })

    expect(script).toContain('Remove-NetFirewallRule')
    expect(script).toContain('SilentlyContinue')
  })

  it('excludes the running uninstall process inside the process-tree roots only', () => {
    const script = generateWindowsInstallationProcessIdsScript({
      root: 'C:/BeeCodeAI',
      excludePid: 4242,
    })

    expect(script).toContain('$exclude = 4242')
    // 位置判据：排除必须落在 roots 的 Where-Object 内，否则 BFS 仍会展开当前进程的子进程。
    const rootsStart = script.indexOf('$roots = @($all | Where-Object {')
    expect(rootsStart).toBeGreaterThanOrEqual(0)
    const rootsBlock = script.slice(rootsStart, script.indexOf('})', rootsStart))
    expect(rootsBlock).toContain('[int]$_.ProcessId -ne $exclude')
    // 末尾输出管道只按 $found 过滤，不能靠它兜底排除（子进程会漏网）。
    const outputBlock = script.slice(script.lastIndexOf('@($all'))
    expect(outputBlock).toContain('$found.ContainsKey')
    expect(outputBlock).not.toContain('-ne $exclude')
  })

  it('keeps waiting while another installation process is still running', async () => {
    const service = new WindowsDaemonService({
      taskName: WINDOWS_TASK_NAME,
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
      workingDirectory: 'C:\\BeeCodeAI',
      logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
      runPowerShell: vi.fn(async () => ''),
      readTaskState: vi.fn(async () => 'Absent'),
      readHealth: vi.fn(async () => false),
      readInstallationProcessIds: vi.fn(async () => [4242]),
    })

    await expect(service.uninstall()).rejects.toThrow('did not unregister within 2 seconds')
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createWindowsDaemonService,
  generateWindowsInstallationProcessIdsScript,
  generateWindowsTaskDefinitionScript,
  generateWindowsTaskScript,
  generateWindowsTaskStateScript,
  parseWindowsTaskDefinition,
  sameWindowsTaskDefinition,
  WindowsDaemonService,
  windowsDaemonReadyForInstall,
  windowsTaskDefinition,
  windowsTaskName,
} from '../../src/cli/daemon-service-windows'

const WINDOWS_TASK_NAME = windowsTaskName('v6')

/** 与多数 install 用例一致的安装参数。 */
const TASK_OPTIONS = {
  executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
  hostExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
  workingDirectory: 'C:\\BeeCodeAI',
  logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
  taskName: WINDOWS_TASK_NAME,
}

/** 构造 Get-ScheduledTask 导出的注册定义 JSON；默认与 TASK_OPTIONS 期望一致。 */
function registeredDefinitionJson(overrides: Record<string, unknown> = {}): string {
  const user = process.env.USERNAME ?? 'winadmin'
  return JSON.stringify({
    ...windowsTaskDefinition(TASK_OPTIONS),
    userId: user,
    triggerUserId: `win11-test\\${user}`,
    ...overrides,
  })
}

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
  beforeEach(() => {
    vi.stubEnv('USERNAME', 'winadmin')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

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
      taskRegistered: true,
    })
    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).toContain(
      'Disable-ScheduledTask',
    )
  })

  it('restarts an existing task without re-registering it', async () => {
    const scripts: string[] = []
    const runPowerShell = vi.fn(async (script: string) => {
      scripts.push(script)
      if (script.includes('hostExecutablePath')) return registeredDefinitionJson()
      return ''
    })
    let healthChecks = 0
    const service = new WindowsDaemonService({
      ...TASK_OPTIONS,
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => healthChecks++ > 0),
    })

    await expect(service.install()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: true,
      taskRegistered: false,
    })

    expect(scripts.join('\n')).not.toContain('Register-ScheduledTask')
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
      localStatus: { body: null, port: null, portError: null, httpError: null, httpStatus: null },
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

  it('exposes the single local probe result and derives health/registered from it', async () => {
    runtimeState.current = { port: 43999, instanceId: 'inst-1', pid: 1, buildId: 'b', startedAt: 0 }
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: 'ok',
            instanceId: 'inst-1',
            computerControl: { register: { state: 'registered' } },
          }),
          { status: 200 },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const service = createWindowsDaemonService('C:\\BeeCodeAI-v6', 'C:\\Users\\alice', 'v6')

      const status = await service.status()

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(status.health).toBe(true)
      expect(status.registered).toBe(true)
      expect(status.localStatus.body).toMatchObject({ instanceId: 'inst-1' })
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

  it('installs a new task and deployment marker, then cleans them up', async () => {
    const runPowerShell = vi.fn(async () => '')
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
      writeDeploymentMarker,
      removeDeploymentMarker,
    })

    await expect(service.install()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: true,
      taskRegistered: true,
    })
    expect(runPowerShell.mock.calls.map(([script]) => script).join('\n')).toContain(
      'Register-ScheduledTask',
    )
    expect(writeDeploymentMarker).toHaveBeenCalledOnce()

    await expect(service.uninstall()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(removeDeploymentMarker).toHaveBeenCalledOnce()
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
      taskRegistered: true,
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

  it('does not re-register when the registered definition matches', async () => {
    const scripts: string[] = []
    const runPowerShell = vi.fn(async (script: string) => {
      scripts.push(script)
      if (script.includes('hostExecutablePath')) return registeredDefinitionJson()
      return ''
    })
    let healthChecks = 0
    const service = new WindowsDaemonService({
      ...TASK_OPTIONS,
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => healthChecks++ > 0),
    })

    const result = await service.install()

    expect(result).toEqual({
      service: WINDOWS_TASK_NAME,
      active: true,
      taskRegistered: false,
    })
    expect(scripts.join('\n')).not.toContain('Register-ScheduledTask')
  })

  it('re-registers when the registered definition drifts', async () => {
    const scripts: string[] = []
    const runPowerShell = vi.fn(async (script: string) => {
      scripts.push(script)
      if (script.includes('hostExecutablePath')) {
        return registeredDefinitionJson({ hostExecutablePath: 'C:\\Old\\beecodeai-desktop.exe' })
      }
      return ''
    })
    let healthChecks = 0
    const service = new WindowsDaemonService({
      ...TASK_OPTIONS,
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => healthChecks++ > 0),
    })

    const result = await service.install()

    expect(result.taskRegistered).toBe(true)
    expect(scripts.join('\n')).toContain('Register-ScheduledTask')
  })

  it('stops a running task before re-registering a drifted definition', async () => {
    const scripts: string[] = []
    const runPowerShell = vi.fn(async (script: string) => {
      scripts.push(script)
      if (script.includes('hostExecutablePath')) {
        return registeredDefinitionJson({ hostExecutablePath: 'C:\\Old\\beecodeai-desktop.exe' })
      }
      return ''
    })
    let healthChecks = 0
    const service = new WindowsDaemonService({
      ...TASK_OPTIONS,
      runPowerShell,
      readTaskState: vi.fn().mockResolvedValueOnce('Running').mockResolvedValue('Ready'),
      readHealth: vi.fn(async () => healthChecks++ > 1),
    })

    const result = await service.install()

    expect(result.taskRegistered).toBe(true)
    const stopIndex = scripts.findIndex((script) => script.includes('Stop-ScheduledTask'))
    const registerIndex = scripts.findIndex((script) => script.includes('Register-ScheduledTask'))
    expect(stopIndex).toBeGreaterThanOrEqual(0)
    expect(registerIndex).toBeGreaterThan(stopIndex)
  })

  it('re-registers conservatively when the registered definition cannot be read', async () => {
    const scripts: string[] = []
    const runPowerShell = vi.fn(async (script: string) => {
      scripts.push(script)
      if (script.includes('hostExecutablePath')) throw new Error('task definition read failed')
      return ''
    })
    const service = new WindowsDaemonService({
      ...TASK_OPTIONS,
      runPowerShell,
      readTaskState: vi.fn(async () => 'Ready'),
      readHealth: vi.fn(async () => false),
    })

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(true)
    expect(scripts.join('\n')).toContain('Register-ScheduledTask')
  })

  it('compares task definitions with the same normalization as hostSync', () => {
    const expected = windowsTaskDefinition(TASK_OPTIONS)
    const current = {
      ...expected,
      hostExecutablePath: 'c:/beecodeai/BEECODEAI-DESKTOP.EXE',
      workingDirectory: 'c:/beecodeai',
      runLevel: 'limited',
      logonType: 'interactive',
      userId: 'win11-test\\winadmin',
      triggerUserId: 'winadmin',
    }

    expect(sameWindowsTaskDefinition(expected, current, 'winadmin')).toBe(true)
  })

  it('treats every generator field change as drift', () => {
    const expected = windowsTaskDefinition(TASK_OPTIONS)
    const base = {
      ...expected,
      userId: 'winadmin',
      triggerUserId: 'win11-test\\winadmin',
    }
    const mutators: Array<(definition: typeof base) => void> = [
      (definition) => {
        definition.hostExecutablePath = 'C:\\Other\\beecodeai-desktop.exe'
      },
      (definition) => {
        definition.arguments = '--other'
      },
      (definition) => {
        definition.workingDirectory = 'C:\\Other'
      },
      (definition) => {
        definition.runLevel = 'Highest'
      },
      (definition) => {
        definition.logonType = 'Password'
      },
      (definition) => {
        definition.triggerAtLogon = false
      },
      (definition) => {
        definition.startWhenAvailable = false
      },
      (definition) => {
        definition.allowStartIfOnBatteries = false
      },
      (definition) => {
        definition.dontStopIfGoingOnBatteries = false
      },
      (definition) => {
        definition.executionTimeLimitZero = false
      },
      (definition) => {
        definition.restartCount = 0
      },
      (definition) => {
        definition.restartIntervalMinutes = 5
      },
      (definition) => {
        definition.description = 'other'
      },
      (definition) => {
        definition.userId = 'OTHER\\someone'
      },
      (definition) => {
        definition.triggerUserId = ''
      },
    ]
    for (const mutate of mutators) {
      const changed = { ...base }
      mutate(changed)
      expect(sameWindowsTaskDefinition(expected, changed, 'winadmin')).toBe(false)
    }
    // taskName 是查找键，不参与比较（与 Rust 一致）。
    const renamed = { ...base, taskName: 'Other Task' }
    expect(sameWindowsTaskDefinition(expected, renamed, 'winadmin')).toBe(true)
  })

  it('parses the registered definition and rejects null or malformed output', () => {
    const parsed = parseWindowsTaskDefinition(registeredDefinitionJson())

    expect(parsed?.hostExecutablePath).toBe(TASK_OPTIONS.hostExecutablePath)
    expect(parsed?.userId).toBe('winadmin')
    expect(parseWindowsTaskDefinition('')).toBeNull()
    expect(parseWindowsTaskDefinition('null')).toBeNull()
    expect(parseWindowsTaskDefinition('not json')).toBeNull()
    expect(parseWindowsTaskDefinition('[]')).toBeNull()

    const partial = parseWindowsTaskDefinition('{"taskName":"BeeCodeAI Daemon v6"}')
    if (partial === null) throw new Error('expected partial definition')
    expect(
      sameWindowsTaskDefinition(windowsTaskDefinition(TASK_OPTIONS), partial, 'winadmin'),
    ).toBe(false)
  })

  it('reads the registered definition with XmlConvert instead of a raw TimeSpan cast', () => {
    const script = generateWindowsTaskDefinitionScript(WINDOWS_TASK_NAME)

    expect(script).toContain('Get-ScheduledTask')
    expect(script).toContain('[System.Xml.XmlConvert]::ToTimeSpan')
    expect(script).not.toContain('[TimeSpan]$settings')
    expect(script).toContain("'BeeCodeAI Daemon v6'")
  })

  it('keeps generator literals aligned with windowsTaskDefinition', () => {
    const script = generateWindowsTaskScript(TASK_OPTIONS)
    const definition = windowsTaskDefinition(TASK_OPTIONS)

    expect(script).toContain(`-Argument '${definition.arguments}'`)
    expect(script).toContain(`-RunLevel ${definition.runLevel}`)
    expect(script).toContain('-ExecutionTimeLimit ([TimeSpan]::Zero)')
    expect(script).toContain(`-RestartCount ${definition.restartCount}`)
    expect(script).toContain(`New-TimeSpan -Minutes ${definition.restartIntervalMinutes}`)
    expect(script).toContain('-StartWhenAvailable')
    expect(script).toContain('-AllowStartIfOnBatteries')
    expect(script).toContain('-DontStopIfGoingOnBatteries')
    expect(script).toContain('New-ScheduledTaskTrigger -AtLogOn')
    expect(script).toContain(`-Description '${definition.description}'`)
  })
})

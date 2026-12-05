import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createWindowsDaemonService,
  currentWindowsUser,
  decodeScheduledTaskOutput,
  generateWindowsTaskXml,
  parseSharingRulePorts,
  parseWindowsTaskXml,
  readWindowsScheduledTask,
  resolveWindowsDesktopExecutable,
  sameWindowsTaskDefinition,
  type WindowsCommandResult,
  WindowsDaemonService,
  type WindowsDaemonServiceDependencies,
  type WindowsScheduledTask,
  windowsDaemonReadyForInstall,
  windowsTaskDefinition,
  windowsTaskName,
} from '../../src/cli/daemon-service-windows'

const WINDOWS_TASK_NAME = windowsTaskName('v6')

/** 与多数 install 用例一致的安装参数。 */
const TASK_OPTIONS = {
  executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
  desktopExecutablePath: 'C:\\BeeCodeAI\\beecodeai-desktop.exe',
  workingDirectory: 'C:\\BeeCodeAI',
  logPath: 'C:\\BeeCodeAI\\logs\\daemon.log',
  taskName: WINDOWS_TASK_NAME,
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

/** 构造 schtasks /XML 的原始字节（UTF-16LE + BOM）。 */
function utf16Xml(xml: string): Buffer {
  return Buffer.from(`\uFEFF${xml}`, 'utf16le')
}

/** 解析生成器 XML 得到的注册定义（默认与 TASK_OPTIONS 期望一致）。 */
function registeredDefinition() {
  const parsed = parseWindowsTaskXml(generateWindowsTaskXml(TASK_OPTIONS, 'winadmin'))
  if (parsed === null) throw new Error('expected parsable task xml')
  return parsed.definition
}

function scheduledTask(overrides: Partial<WindowsScheduledTask> = {}): WindowsScheduledTask {
  return { exists: true, enabled: true, definition: registeredDefinition(), ...overrides }
}

function scheduledTaskWithRunLevel(level: 'Limited' | 'Highest'): WindowsScheduledTask {
  const parsed = parseWindowsTaskXml(
    generateWindowsTaskXml({ ...TASK_OPTIONS, runLevel: level }, 'winadmin'),
  )
  if (parsed === null) throw new Error('expected parsable task xml')
  return { exists: true, enabled: true, definition: parsed.definition }
}

const ABSENT_TASK: WindowsScheduledTask = { exists: false, enabled: false, definition: null }

/** 记录 argv 并可定制结果的命令执行器。 */
function createRunner(
  respond: (argv: string[]) => Partial<WindowsCommandResult> | undefined = () => undefined,
) {
  const calls: string[][] = []
  const runCommand = vi.fn(async (argv: string[]): Promise<WindowsCommandResult> => {
    calls.push(argv)
    // 默认把 /Query /XML 当成「能读出当前任务定义」，让删除重建路径有备份可用。
    const fallback =
      argv[0] === 'schtasks' && argv.includes('/Query')
        ? { stdout: utf16Xml(generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')) }
        : undefined
    const result = respond(argv) ?? fallback ?? {}
    return {
      exitCode: result.exitCode ?? 0,
      stdout: result.stdout ?? Buffer.alloc(0),
      stderr: result.stderr ?? '',
    }
  })
  return { runCommand, calls }
}

function baseDependencies(
  overrides: Partial<WindowsDaemonServiceDependencies> = {},
): WindowsDaemonServiceDependencies {
  const { runCommand } = createRunner()
  return {
    ...TASK_OPTIONS,
    deployment: 'v6',
    runCommand,
    readTask: async () => scheduledTask(),
    readHealth: async () => false,
    readRuntimeState: () => null,
    writeTaskXmlFile: async () => '/tmp/beecodeai-task.xml',
    ...overrides,
  }
}

describe('Windows daemon scheduled task service：已存在任务时删除重建', () => {
  function serviceWith(
    task: WindowsScheduledTask,
    respond: (argv: string[]) => Partial<WindowsCommandResult> | undefined,
  ) {
    const { runCommand, calls } = createRunner(respond)
    let written = 0
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => task,
        writeTaskXmlFile: async () => {
          written += 1
          return `/tmp/beecodeai-task-${written}.xml`
        },
      }),
    )
    return { service, calls }
  }

  it('没有已存在任务时直接 /Create，不 /Query 也不 /Delete', async () => {
    const { service, calls } = serviceWith(ABSENT_TASK, () => undefined)

    await service.install({ start: false })

    expect(calls[0]?.includes('/Create')).toBe(true)
    expect(calls.some((argv) => argv.includes('/Query'))).toBe(false)
    expect(calls.some((argv) => argv.includes('/Delete'))).toBe(false)
  })

  it('任务定义漂移时按 /Query → /Delete → /Create 顺序重建', async () => {
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const { service, calls } = serviceWith(drifted, () => undefined)

    await service.install({ start: false })

    const deleteIndex = calls.findIndex((argv) => argv.includes('/Delete'))
    const queryIndex = calls.findIndex((argv) => argv.includes('/Query'))
    expect(queryIndex).toBeGreaterThanOrEqual(0)
    expect(deleteIndex).toBeGreaterThan(queryIndex)
    expect(calls[deleteIndex + 1]?.includes('/Create')).toBe(true)
  })

  it('/Delete 失败时不 /Create，并保留原始 stderr', async () => {
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const { service, calls } = serviceWith(drifted, (argv) =>
      argv.includes('/Delete') ? { exitCode: 1, stderr: 'Access is denied.' } : undefined,
    )

    await expect(service.install({ start: false })).rejects.toThrow(/Access is denied/)
    const creates = calls.filter((argv) => argv.includes('/Create'))
    expect(creates).toHaveLength(0)
  })

  it('/Create 失败后回滚成功：用备份 XML 恢复并保留原始错误', async () => {
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    let creates = 0
    const { service, calls } = serviceWith(drifted, (argv) => {
      if (!argv.includes('/Create')) return undefined
      creates += 1
      return creates === 1 ? { exitCode: 1, stderr: 'ERROR: Access is denied.' } : undefined
    })

    const error = await service.install({ start: false }).then(
      () => null,
      (reason: Error) => reason,
    )

    expect(error?.message).toMatch(/Access is denied/)
    expect(error?.message).toMatch(/已回滚/)
    const createCalls = calls.filter((argv) => argv.includes('/Create'))
    expect(createCalls).toHaveLength(2)
    expect(createCalls[1]?.[5]).toBe('/tmp/beecodeai-task-2.xml')
  })

  it('/Create 失败且回滚失败：错误写明需要重新安装', async () => {
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const { service } = serviceWith(drifted, (argv) =>
      argv.includes('/Create') ? { exitCode: 1, stderr: 'ERROR: Access is denied.' } : undefined,
    )

    await expect(service.install({ start: false })).rejects.toThrow(/需要重新安装/)
  })

  it('/Query 导出失败时不删除旧任务', async () => {
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const { service, calls } = serviceWith(drifted, (argv) =>
      argv.includes('/Query') ? { exitCode: 1, stderr: 'Access is denied.' } : undefined,
    )

    await expect(service.install({ start: false })).rejects.toThrow(/导出已存在任务定义失败/)
    expect(calls.some((argv) => argv.includes('/Delete'))).toBe(false)
  })
})

describe('currentWindowsUser', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('maps WORKGROUP to the computer name so schtasks can resolve it', () => {
    vi.stubEnv('USERNAME', 'winadmin')
    vi.stubEnv('USERDOMAIN', 'WORKGROUP')
    vi.stubEnv('COMPUTERNAME', 'win11-test')
    expect(currentWindowsUser()).toBe('win11-test\\winadmin')
  })

  it('keeps a real domain qualifier', () => {
    vi.stubEnv('USERNAME', 'alice')
    vi.stubEnv('USERDOMAIN', 'CORP')
    vi.stubEnv('COMPUTERNAME', 'PC1')
    expect(currentWindowsUser()).toBe('CORP\\alice')
  })
})

describe('schtasks XML parsing', () => {
  it('decodes UTF-16LE output with a BOM back to the original text', () => {
    const xml = generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')
    expect(decodeScheduledTaskOutput(utf16Xml(xml))).toBe(xml)
  })

  it('decodes UTF-8 output without a BOM (piped schtasks output)', () => {
    const xml = generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')
    expect(decodeScheduledTaskOutput(Buffer.from(xml, 'utf8'))).toBe(xml)
  })

  it('treats a missing Settings Enabled element as true', () => {
    const parsed = parseWindowsTaskXml(
      '<Task><Settings><StartWhenAvailable>true</StartWhenAvailable></Settings></Task>',
    )
    expect(parsed?.enabled).toBe(true)
  })

  it('does not let the LogonTrigger Enabled decide the task enabled bit', () => {
    const parsed = parseWindowsTaskXml(
      '<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>' +
        '<Settings><Enabled>false</Enabled></Settings></Task>',
    )
    expect(parsed?.enabled).toBe(false)
  })

  it('reads the task with schtasks /Query /XML and decodes its fields', async () => {
    const xml = generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')
    const { runCommand, calls } = createRunner(() => ({ stdout: utf16Xml(xml) }))

    const task = await readWindowsScheduledTask(runCommand, WINDOWS_TASK_NAME)

    expect(calls).toEqual([['schtasks', '/Query', '/TN', WINDOWS_TASK_NAME, '/XML']])
    expect(task.exists).toBe(true)
    expect(task.enabled).toBe(true)
    expect(task.definition?.desktopExecutablePath).toBe(TASK_OPTIONS.desktopExecutablePath)
    expect(task.definition?.arguments).toBe('supervise-daemon')
    expect(task.definition?.userId).toBe('winadmin')
  })

  it('treats a non-zero exit with no valid XML as Absent without matching error text', async () => {
    const { runCommand } = createRunner(() => ({
      exitCode: 1,
      stdout: Buffer.from('ERROR: The system cannot find the file specified.\n', 'utf8'),
    }))

    await expect(readWindowsScheduledTask(runCommand, WINDOWS_TASK_NAME)).resolves.toEqual({
      exists: false,
      enabled: false,
      definition: null,
    })
  })
})

describe('Windows task XML generation', () => {
  it('generates a language-independent definition with all Register semantics', () => {
    const xml = generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')

    expect(xml).toContain('<Command>C:\\BeeCodeAI\\beecodeai-desktop.exe</Command>')
    expect(xml).toContain('<Arguments>supervise-daemon</Arguments>')
    expect(xml).toContain('<WorkingDirectory>C:\\BeeCodeAI</WorkingDirectory>')
    expect(xml).toContain('<LogonTrigger>')
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>')
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>')
    expect(xml).toContain('<IdleSettings>')
    expect(xml).toContain('<StopOnIdleEnd>false</StopOnIdleEnd>')
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>')
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>')
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>')
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>')
    expect(xml).toContain('<Interval>PT1M</Interval>')
    expect(xml).toContain('<Count>3</Count>')
    expect(xml).toContain('<Description>BeeCodeAI user daemon</Description>')
    expect(xml).not.toContain('powershell')
  })

  it('generates HighestAvailable only when admin mode is requested', () => {
    const xml = generateWindowsTaskXml({ ...TASK_OPTIONS, runLevel: 'Highest' }, 'winadmin')
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>')
    const parsed = parseWindowsTaskXml(xml)
    expect(parsed?.definition.runLevel).toBe('Highest')
    expect(parsed?.definition.stopOnIdleEnd).toBe(false)
  })

  it('round-trips through parseWindowsTaskXml into the structured definition', () => {
    const expected = windowsTaskDefinition(TASK_OPTIONS)
    const parsed = parseWindowsTaskXml(generateWindowsTaskXml(TASK_OPTIONS, 'winadmin'))
    if (parsed === null) throw new Error('expected parsable task xml')
    expect(sameWindowsTaskDefinition(expected, parsed.definition, 'winadmin')).toBe(true)
  })

  it('escapes XML special characters in paths and arguments', () => {
    const xml = generateWindowsTaskXml(
      { ...TASK_OPTIONS, desktopExecutablePath: 'C:\\A&B\\x<y>.exe' },
      'winadmin',
    )
    expect(xml).toContain('<Command>C:\\A&amp;B\\x&lt;y&gt;.exe</Command>')
    const parsed = parseWindowsTaskXml(xml)
    expect(parsed?.definition.desktopExecutablePath).toBe('C:\\A&B\\x<y>.exe')
  })
})

describe('Windows daemon scheduled task service', () => {
  beforeEach(() => {
    vi.stubEnv('USERNAME', 'winadmin')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    runtimeState.current = null
  })

  it('accepts local health while Server registration is retrying', () => {
    expect(
      windowsDaemonReadyForInstall({
        status: 'ok',
        computerControl: { register: { state: 'retrying' } },
      }),
    ).toBe(true)
  })

  it('starts the task with schtasks /Change /ENABLE then /Run after health and registration', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => scheduledTask(),
        readHealth: async () => true,
        readRegistered: async () => true,
      }),
    )

    await expect(service.start()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })
    expect(calls).toEqual([
      ['schtasks', '/Change', '/TN', WINDOWS_TASK_NAME, '/ENABLE'],
      ['schtasks', '/Run', '/TN', WINDOWS_TASK_NAME],
    ])
  })

  it('waits for the local probe to report registered after task start', async () => {
    const { runCommand } = createRunner()
    let probes = 0
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => scheduledTask(),
        readLocalStatus: async () => {
          probes += 1
          return {
            body: {
              status: 'ok',
              computerControl: { register: { state: probes >= 2 ? 'registered' : 'retrying' } },
            },
            port: 43999,
            portError: null,
            httpError: null,
            httpStatus: 200,
          }
        },
      }),
    )

    await expect(service.start()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: true })
    expect(probes).toBe(2)
  })

  it('rejects start when the daemon never becomes healthy and registered', async () => {
    const { runCommand } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readHealth: async () => false }),
    )

    await expect(service.waitForReady(0)).rejects.toThrow('did not become healthy and registered')
  })

  it('ignores a non-zero schtasks /End when the task is not running', async () => {
    const { runCommand, calls } = createRunner((argv) =>
      argv.includes('/End')
        ? { exitCode: 1, stderr: 'ERROR: The task is not currently running.' }
        : undefined,
    )
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readHealth: async () => false }),
    )

    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
    // 停止必须顺带禁用任务：只 /End 的话周期触发会在 1 分钟内把它拉回来。
    expect(calls).toEqual([
      ['schtasks', '/End', '/TN', WINDOWS_TASK_NAME],
      ['schtasks', '/Change', '/TN', WINDOWS_TASK_NAME, '/DISABLE'],
    ])
  })

  it('kills only the runtime pid after /End and tolerates a stale pid', async () => {
    const { runCommand, calls } = createRunner((argv) =>
      argv[0] === 'taskkill' ? { exitCode: 1, stderr: 'not found' } : {},
    )
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readRuntimeState: () => ({
          port: 1,
          instanceId: 'inst',
          pid: 4242,
          buildId: 'b',
          startedAt: 0,
        }),
        readHealth: async () => false,
      }),
    )

    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
    expect(calls).toEqual([
      ['schtasks', '/End', '/TN', WINDOWS_TASK_NAME],
      ['schtasks', '/Change', '/TN', WINDOWS_TASK_NAME, '/DISABLE'],
      ['taskkill', '/PID', '4242', '/T', '/F'],
    ])
  })

  it('creates the task from a UTF-16 XML file through schtasks /Create', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ABSENT_TASK,
        readHealth: async () => true,
      }),
    )

    await expect(service.install()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: true,
      taskRegistered: true,
    })
    expect(calls[0]).toEqual([
      'schtasks',
      '/Create',
      '/TN',
      WINDOWS_TASK_NAME,
      '/XML',
      '/tmp/beecodeai-task.xml',
      '/F',
    ])
    expect(calls.slice(1)).toEqual([
      ['schtasks', '/Change', '/TN', WINDOWS_TASK_NAME, '/ENABLE'],
      ['schtasks', '/Run', '/TN', WINDOWS_TASK_NAME],
    ])
  })

  it('does not re-register when the registered definition matches', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readTask: async () => scheduledTask() }),
    )

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(false)
    expect(calls.some((argv) => argv.includes('/Create'))).toBe(false)
  })

  it('re-registers when the registered definition drifts and stops the task first', async () => {
    const { runCommand, calls } = createRunner()
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readTask: async () => drifted }),
    )

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(true)
    const endIndex = calls.findIndex((argv) => argv.includes('/End'))
    const createIndex = calls.findIndex((argv) => argv.includes('/Create'))
    expect(endIndex).toBeGreaterThanOrEqual(0)
    expect(createIndex).toBeGreaterThan(endIndex)
  })

  it('创建失败文案不再提示「任务已存在」，保留原始 stderr 与回滚结果', async () => {
    const { runCommand } = createRunner((argv) =>
      argv.includes('/Create') ? { exitCode: 1, stderr: '错误: 拒绝访问。' } : undefined,
    )
    const drifted = scheduledTask({
      definition: {
        ...registeredDefinition(),
        desktopExecutablePath: 'C:\\Old\\beecodeai-desktop.exe',
      },
    })
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readTask: async () => drifted }),
    )

    const error = await service.install({ start: false }).catch((value: unknown) => value)

    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/创建计划任务失败/)
    expect(String(error)).not.toMatch(/计划任务已存在/)
    expect(String(error)).toMatch(/拒绝访问/)
  })

  it('explains admin permission when creating a Highest task without elevation', async () => {
    const { runCommand } = createRunner((argv) =>
      argv.includes('/Create') ? { exitCode: 1, stderr: '错误: 拒绝访问。' } : undefined,
    )
    const current = scheduledTaskWithRunLevel('Highest')
    const drifted = {
      ...current,
      definition: { ...current.definition!, stopOnIdleEnd: true },
    }
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => drifted,
        readRunAsAdmin: async () => true,
      }),
    )

    const error = await service.install({ start: false }).catch((value: unknown) => value)

    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/创建管理员计划任务需要管理员权限/)
    expect(String(error)).toMatch(/拒绝访问/)
  })

  it('re-registers conservatively when the definition cannot be parsed', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ({ exists: true, enabled: true, definition: null }),
      }),
    )

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(true)
    expect(calls.some((argv) => argv.includes('/Create'))).toBe(true)
  })

  it('installs the task disabled while waiting for configuration', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readTask: async () => ABSENT_TASK }),
    )

    await expect(service.install({ start: false })).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
      taskRegistered: true,
    })
    expect(calls.some((argv) => argv.includes('/DISABLE'))).toBe(true)
  })

  it('keeps the task enabled when installing without start but with configuration', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ABSENT_TASK,
        readHealth: async () => false,
      }),
    )

    await expect(service.install({ start: false, enable: true })).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
      taskRegistered: true,
    })
    expect(calls.some((argv) => argv.includes('/ENABLE'))).toBe(true)
    expect(calls.some((argv) => argv.includes('/DISABLE'))).toBe(false)
  })

  it('generates HighestAvailable when admin mode setting is true', async () => {
    const captured: string[] = []
    const { runCommand } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ABSENT_TASK,
        readRunAsAdmin: async () => true,
        writeTaskXmlFile: async (xml) => {
          captured.push(xml)
          return '/tmp/beecodeai-task.xml'
        },
        readHealth: async () => true,
      }),
    )

    await service.install()

    expect(captured[0]).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(captured[0]).toContain('<StopOnIdleEnd>false</StopOnIdleEnd>')
  })

  it('does not persist false when the task is absent during migration', async () => {
    const captured: string[] = []
    const writeRunAsAdmin = vi.fn(async () => undefined)
    const { runCommand } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ABSENT_TASK,
        readRunAsAdmin: async () => null,
        writeRunAsAdmin,
        writeTaskXmlFile: async (xml) => {
          captured.push(xml)
          return '/tmp/beecodeai-task.xml'
        },
        readHealth: async () => true,
      }),
    )

    await service.install()

    expect(writeRunAsAdmin).not.toHaveBeenCalled()
    expect(captured[0]).toContain('<RunLevel>LeastPrivilege</RunLevel>')
  })

  it('generates LeastPrivilege when admin mode setting is false', async () => {
    const captured: string[] = []
    const { runCommand } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => scheduledTaskWithRunLevel('Highest'),
        readRunAsAdmin: async () => false,
        writeTaskXmlFile: async (xml) => {
          captured.push(xml)
          return '/tmp/beecodeai-task.xml'
        },
        readHealth: async () => false,
      }),
    )

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(true)
    expect(captured[0]).toContain('<RunLevel>LeastPrivilege</RunLevel>')
  })

  it('migrates a missing admin setting from an existing Highest task', async () => {
    const captured: string[] = []
    const writeRunAsAdmin = vi.fn(async () => undefined)
    const { runCommand } = createRunner()
    const current = scheduledTaskWithRunLevel('Highest')
    const drifted = {
      ...current,
      definition: { ...current.definition!, stopOnIdleEnd: true },
    }
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => drifted,
        readRunAsAdmin: async () => null,
        writeRunAsAdmin,
        writeTaskXmlFile: async (xml) => {
          captured.push(xml)
          return '/tmp/beecodeai-task.xml'
        },
        readHealth: async () => false,
      }),
    )

    const result = await service.install({ start: false })

    expect(result.taskRegistered).toBe(true)
    expect(writeRunAsAdmin).toHaveBeenCalledWith(true)
    expect(captured[0]).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(captured[0]).toContain('<StopOnIdleEnd>false</StopOnIdleEnd>')
  })

  it('uninstalls with schtasks /Delete and clears the deployment marker', async () => {
    let present = true
    const { runCommand, calls } = createRunner((argv) => {
      if (argv.includes('/Delete')) present = false
      return {}
    })
    const removeDeploymentMarker = vi.fn(async () => {})
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => (present ? scheduledTask() : ABSENT_TASK),
        readHealth: async () => false,
        removeDeploymentMarker,
      }),
    )

    await expect(service.uninstall()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(calls).toContainEqual(['schtasks', '/Delete', '/TN', WINDOWS_TASK_NAME, '/F'])
    expect(removeDeploymentMarker).toHaveBeenCalledOnce()
  })

  it('uninstalls idempotently when the task is absent', async () => {
    const { runCommand, calls } = createRunner(() => ({}))
    const service = new WindowsDaemonService(
      baseDependencies({
        runCommand,
        readTask: async () => ABSENT_TASK,
        readHealth: async () => false,
      }),
    )

    await expect(service.uninstall()).resolves.toEqual({
      service: WINDOWS_TASK_NAME,
      active: false,
    })
    expect(calls.some((argv) => argv.includes('/Delete'))).toBe(false)
  })

  it('卸载只清本部署的侧车，按记录端口删规则', async () => {
    const saved = process.env.LOCALAPPDATA
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-sharing-'))
    process.env.LOCALAPPDATA = root
    try {
      await mkdir(join(root, 'BeeCodeAI'), { recursive: true })
      const record = (deployment: string, port: number) =>
        JSON.stringify({
          deployment,
          port,
          targetAddress: '127.0.0.1',
          targetPort: port,
          createdAt: '1',
        })
      await writeFile(join(root, 'BeeCodeAI', 'sharing-v6.json'), record('v6', 9630))
      await writeFile(join(root, 'BeeCodeAI', 'sharing-prod.json'), record('prod', 19630))
      const { runCommand, calls } = createRunner(() => ({}))
      const service = new WindowsDaemonService(baseDependencies({ runCommand }))

      await service.removeSharingRules()

      expect(calls.filter((argv) => argv[0] === 'netsh')).toEqual([
        ['netsh', 'advfirewall', 'firewall', 'show', 'rule', 'name=all'],
        ['netsh', 'advfirewall', 'firewall', 'delete', 'rule', 'name=BeeCodeAI-v6-9630'],
        [
          'netsh',
          'interface',
          'portproxy',
          'delete',
          'v4tov4',
          'listenaddress=0.0.0.0',
          'listenport=9630',
        ],
      ])
      await expect(access(join(root, 'BeeCodeAI', 'sharing-v6.json'))).rejects.toThrow()
      // 同机另一个部署的共享不能被带走。
      expect(
        await access(join(root, 'BeeCodeAI', 'sharing-prod.json')).then(
          () => true,
          () => false,
        ),
      ).toBe(true)
    } finally {
      process.env.LOCALAPPDATA = saved
      await rm(root, { recursive: true, force: true })
    }
  })

  it('侧车丢了也能按防火墙规则名清掉本部署的端口', async () => {
    const saved = process.env.LOCALAPPDATA
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-sharing-'))
    process.env.LOCALAPPDATA = root
    try {
      await mkdir(join(root, 'BeeCodeAI'), { recursive: true })
      await writeFile(
        join(root, 'BeeCodeAI', 'sharing-port-v6.json'),
        JSON.stringify({ deployment: 'v6', port: 9543 }),
      )
      const listing = [
        '规则名称:                             BeeCodeAI-v6-9543',
        '规则名称:                             BeeCodeAI-v6-9542',
        '规则名称:                             BeeCodeAI-v60-9544',
        '规则名称:                             BeeCodeAI-prod-9617',
      ].join('\r\n')
      const { runCommand, calls } = createRunner((argv) =>
        argv.includes('show') ? { stdout: Buffer.from(listing) } : {},
      )
      const service = new WindowsDaemonService(baseDependencies({ runCommand }))

      await service.removeSharingRules()

      const deleted = calls
        .filter((argv) => argv.includes('delete'))
        .map((argv) => argv[argv.length - 1])
      expect(deleted).toEqual([
        'name=BeeCodeAI-v6-9542',
        'listenport=9542',
        'name=BeeCodeAI-v6-9543',
        'listenport=9543',
      ])
      // 前缀相近的部署（v60）和别的部署（prod）不能被带走。
      expect(calls.some((argv) => argv.join(' ').includes('v60'))).toBe(false)
      expect(calls.some((argv) => argv.join(' ').includes('prod'))).toBe(false)
      await expect(access(join(root, 'BeeCodeAI', 'sharing-port-v6.json'))).rejects.toThrow()
    } finally {
      process.env.LOCALAPPDATA = saved
      await rm(root, { recursive: true, force: true })
    }
  })

  it('删规则失败时保留侧车并写到 stderr', async () => {
    const saved = process.env.LOCALAPPDATA
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-sharing-'))
    process.env.LOCALAPPDATA = root
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await mkdir(join(root, 'BeeCodeAI'), { recursive: true })
      await writeFile(
        join(root, 'BeeCodeAI', 'sharing-v6.json'),
        JSON.stringify({
          deployment: 'v6',
          port: 9630,
          targetAddress: '127.0.0.1',
          targetPort: 9630,
          createdAt: '1',
        }),
      )
      const { runCommand } = createRunner((argv) =>
        argv[0] === 'netsh' ? { exitCode: 5, stderr: '需要提升' } : {},
      )
      const service = new WindowsDaemonService(baseDependencies({ runCommand }))

      await service.removeSharingRules()

      expect(error).toHaveBeenCalled()
      // 失败不能把侧车删掉，否则下次没线索重试。
      expect(
        await access(join(root, 'BeeCodeAI', 'sharing-v6.json')).then(
          () => true,
          () => false,
        ),
      ).toBe(true)
    } finally {
      error.mockRestore()
      process.env.LOCALAPPDATA = saved
      await rm(root, { recursive: true, force: true })
    }
  })

  it('maps task existence, enabled and local health to task state', async () => {
    const cases: Array<[WindowsScheduledTask, boolean, string]> = [
      [ABSENT_TASK, false, 'Absent'],
      [scheduledTask({ enabled: false }), true, 'Disabled'],
      [scheduledTask(), false, 'Ready'],
      [scheduledTask(), true, 'Running'],
    ]
    for (const [task, health, expected] of cases) {
      const service = new WindowsDaemonService(
        baseDependencies({ readTask: async () => task, readHealth: async () => health }),
      )
      const status = await service.status()
      expect(status.taskState).toBe(expected)
      expect(status.enabled).toBe(task.exists && task.enabled)
    }
  })

  it('requires registration as well as local health before reporting active', async () => {
    const service = new WindowsDaemonService(
      baseDependencies({
        readTask: async () => scheduledTask(),
        readHealth: async () => true,
        readRegistered: async () => false,
      }),
    )

    await expect(service.status()).resolves.toMatchObject({
      active: false,
      taskState: 'Running',
      health: true,
      registered: false,
    })
  })

  it('reads the log file directly and returns the requested tail', async () => {
    const path = join(tmpdir(), `beecodeai-daemon-logs-${Date.now()}.log`)
    await writeFile(path, 'a\nb\nc\nd\n')
    try {
      const service = new WindowsDaemonService(baseDependencies({ logPath: path }))
      await expect(service.logs('2')).resolves.toBe('c\nd\n')
    } finally {
      await rm(path, { force: true })
    }
  })

  it('fails install when the daemon never becomes healthy', async () => {
    const service = new WindowsDaemonService(
      baseDependencies({ readTask: async () => scheduledTask(), readHealth: async () => false }),
    )

    await expect(service.waitForHealth(0)).rejects.toThrow('did not become healthy')
  })

  it('compares task definitions with the same normalization as desktop sync', () => {
    const expected = windowsTaskDefinition(TASK_OPTIONS)
    const current = {
      ...expected,
      desktopExecutablePath: 'c:/beecodeai/BEECODEAI-DESKTOP.EXE',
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
        definition.desktopExecutablePath = 'C:\\Other\\beecodeai-desktop.exe'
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
        definition.stopOnIdleEnd = true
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
})

describe('createWindowsDaemonService local probe', () => {
  afterEach(() => {
    runtimeState.current = null
    vi.unstubAllGlobals()
  })

  it('probes the published runtime port for health', async () => {
    runtimeState.current = { port: 43999, instanceId: 'inst-1', pid: 1, buildId: 'b', startedAt: 0 }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'ok', instanceId: 'inst-1' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const service = createWindowsDaemonService(
      'C:\\BeeCodeAI-v6',
      'C:\\Users\\alice',
      'v6',
      fetch,
      {
        exists: () => true,
      },
    )
    await service.status()

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:43999/api/daemon/status',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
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

    const service = createWindowsDaemonService(
      'C:\\BeeCodeAI-v6',
      'C:\\Users\\alice',
      'v6',
      fetch,
      {
        exists: () => true,
      },
    )
    const status = await service.status()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(status.health).toBe(true)
    expect(status.registered).toBe(true)
    expect(status.localStatus.body).toMatchObject({ instanceId: 'inst-1' })
  })

  it('does not probe when no runtime state is published', async () => {
    runtimeState.current = null
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const service = createWindowsDaemonService(
      'C:\\BeeCodeAI-v6',
      'C:\\Users\\alice',
      'v6',
      fetch,
      {
        exists: () => true,
      },
    )
    const status = await service.status()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(status.health).toBe(false)
    expect(status.registered).toBe(false)
  })
})

describe('resolveWindowsDesktopExecutable', () => {
  const base = { deployment: 'v6', installRoot: 'C:\\BeeCodeAI-v6' }

  it('prefers explicit --desktop-executable', () => {
    expect(
      resolveWindowsDesktopExecutable({
        ...base,
        explicit: 'C:\\opt\\desktop.exe',
        envValue: 'C:\\env\\desktop.exe',
        localAppData: 'C:\\Local',
        exists: () => true,
      }),
    ).toBe(resolve('C:\\opt\\desktop.exe'))
  })

  it('uses BEECODEAI_DESKTOP_BINARY when no explicit is provided', () => {
    expect(
      resolveWindowsDesktopExecutable({
        ...base,
        envValue: 'C:\\env\\desktop.exe',
        localAppData: 'C:\\Local',
        exists: () => true,
      }),
    ).toBe(resolve('C:\\env\\desktop.exe'))
  })

  it('resolves the Velopack current path by deployment', () => {
    const fixed = join('C:\\Local', 'BeeCodeAI-Desktop-v6', 'current', 'beecodeai-desktop.exe')
    expect(
      resolveWindowsDesktopExecutable({
        ...base,
        localAppData: 'C:\\Local',
        exists: (path) => path === fixed,
      }),
    ).toBe(fixed)
  })

  it('falls back to the legacy same-directory exe', () => {
    const legacy = join('C:\\BeeCodeAI-v6', 'beecodeai-desktop.exe')
    expect(resolveWindowsDesktopExecutable({ ...base, exists: (path) => path === legacy })).toBe(
      legacy,
    )
  })

  it('fails clearly when no candidate exists', () => {
    expect(() => resolveWindowsDesktopExecutable({ ...base, exists: () => false })).toThrow(
      /无法解析 Windows 桌面端二进制/,
    )
  })
})

describe('周期触发与停止语义（掉线自愈）', () => {
  it('generates a TimeTrigger with a 1-minute repetition', () => {
    const xml = generateWindowsTaskXml(TASK_OPTIONS, 'winadmin')
    expect(xml).toContain('<TimeTrigger>')
    expect(xml).toContain('<StartBoundary>2020-01-01T00:00:00</StartBoundary>')
    expect(xml).toContain('<Repetition>')
    expect(xml).toContain('<Interval>PT1M</Interval>')
    // 周期触发必须挂在 TimeTrigger 上：挂在 LogonTrigger 上会话中途不会生效。
    const triggers = xml.slice(xml.indexOf('<Triggers>'), xml.indexOf('</Triggers>'))
    const timeTrigger = triggers.slice(triggers.indexOf('<TimeTrigger>'))
    expect(timeTrigger).toContain('<Interval>PT1M</Interval>')
    expect(triggers.slice(0, triggers.indexOf('<TimeTrigger>'))).not.toContain('<Repetition>')
  })

  it('round-trips the repetition interval through the parser', () => {
    const parsed = parseWindowsTaskXml(generateWindowsTaskXml(TASK_OPTIONS, 'winadmin'))
    expect(parsed?.definition.repetitionIntervalMinutes).toBe(1)
  })

  it('treats a task without the periodic trigger as stale so it gets re-registered', () => {
    const expected = windowsTaskDefinition(TASK_OPTIONS)
    const legacy = { ...registeredDefinition(), repetitionIntervalMinutes: 0 }
    expect(sameWindowsTaskDefinition(expected, legacy, 'winadmin')).toBe(false)
    expect(sameWindowsTaskDefinition(expected, registeredDefinition(), 'winadmin')).toBe(true)
  })

  it('does not disable the task on stop when it does not exist', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readTask: async () => ABSENT_TASK }),
    )

    await expect(service.stop()).resolves.toEqual({ service: WINDOWS_TASK_NAME, active: false })
    expect(calls).toEqual([['schtasks', '/End', '/TN', WINDOWS_TASK_NAME]])
  })

  it('disables the task before it returns from the health loop', async () => {
    const { runCommand, calls } = createRunner()
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readHealth: async () => false }),
    )

    await service.stop()
    const disableIndex = calls.findIndex((argv) => argv.includes('/DISABLE'))
    expect(disableIndex).toBeGreaterThanOrEqual(0)
    // 循环里的成功路径直接 return，禁用必须发生在它之前。
    expect(calls[disableIndex]).toEqual([
      'schtasks',
      '/Change',
      '/TN',
      WINDOWS_TASK_NAME,
      '/DISABLE',
    ])
  })

  it('surfaces a disable failure instead of silently leaving the task enabled', async () => {
    const { runCommand } = createRunner((argv) =>
      argv.includes('/DISABLE') ? { exitCode: 1, stderr: 'access denied' } : undefined,
    )
    const service = new WindowsDaemonService(
      baseDependencies({ runCommand, readHealth: async () => false }),
    )

    await expect(service.stop()).rejects.toThrow('schtasks /Change /DISABLE failed')
  })

  it('clears the quit marker when starting so a previous quit does not block recovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'beecodeai-quit-'))
    try {
      const quitMarker = join(root, '.quit')
      await writeFile(quitMarker, 'quit\n')

      const { runCommand } = createRunner()
      const service = new WindowsDaemonService(
        baseDependencies({
          runCommand,
          workingDirectory: root,
          readLocalStatus: async () => ({
            body: { status: 'ok', computerControl: { register: { state: 'registered' } } },
            port: 43999,
            portError: null,
            httpError: null,
            httpStatus: 200,
          }),
        }),
      )

      await service.start()
      await expect(access(quitMarker)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('parseSharingRulePorts：从防火墙规则名找回共享端口', () => {
  it('只认本部署的完整规则名前缀，前缀相近的部署不算', () => {
    const listing = [
      '规则名称:                             BeeCodeAI-v6-9542',
      '规则名称:                             BeeCodeAI-v60-9543',
      '规则名称:                             BeeCodeAI-v6-9545',
      '规则名称:                             SomeOtherRule-9542',
      '规则名称:                             BeeCodeAI-v6-',
    ].join('\r\n')
    expect(parseSharingRulePorts(listing, 'v6')).toEqual([9542, 9545])
    expect(parseSharingRulePorts(listing, 'v60')).toEqual([9543])
    expect(parseSharingRulePorts('', 'v6')).toEqual([])
    // 旧版本留在 9630 上的规则也要找回来清掉。
    expect(parseSharingRulePorts('规则名称: BeeCodeAI-v6-9630', 'v6')).toEqual([9630])
  })
})

import { spawn } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { probeDaemonStatus, readDeploymentRuntimeState } from './shared'

export function windowsTaskName(deployment: string): string {
  return `BeeCodeAI Daemon ${deployment}`
}

export function windowsDaemonReadyForInstall(body: { status?: string }): boolean {
  return body.status === 'ok'
}

export type WindowsTaskState = 'Unknown' | 'Absent' | 'Disabled' | 'Queued' | 'Ready' | 'Running'

export interface WindowsDaemonServiceResult {
  service: string
  active: boolean
  /** 本次 install 是否注册/重注册了 Scheduled Task（false 表示定义一致，未触碰任务定义）。 */
  taskRegistered?: boolean
}

/** 一次本地 /api/daemon/status 探测的原始 body 与失败原因。 */
export interface WindowsLocalStatus {
  body: Record<string, unknown> | null
  port: number | null
  portError: string | null
  httpError: string | null
  httpStatus: number | null
}

const EMPTY_LOCAL_STATUS: WindowsLocalStatus = {
  body: null,
  port: null,
  portError: null,
  httpError: null,
  httpStatus: null,
}

function registerStateFrom(body: Record<string, unknown> | null): string | null {
  const register = (body?.computerControl as { register?: { state?: string } } | undefined)
    ?.register
  return register?.state ?? null
}

export interface WindowsDaemonServiceStatus extends WindowsDaemonServiceResult {
  mode: 'scheduled-task'
  enabled: boolean
  taskState: WindowsTaskState
  health: boolean
  registered: boolean
  localStatus: WindowsLocalStatus
}

export interface WindowsDaemonServiceDependencies {
  executablePath: string
  hostExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
  runPowerShell: (script: string) => Promise<string>
  runPowerShellFollow?: (script: string) => Promise<void>
  readTaskState: () => Promise<WindowsTaskState>
  readTaskEnabled?: () => Promise<boolean>
  /** 一次 PowerShell 同时取任务状态与启用位；提供时 status() 不再分别调用上面两个。 */
  readTaskStatus?: () => Promise<{ state: WindowsTaskState; enabled: boolean }>
  readHealth: () => Promise<boolean>
  readRegistered?: () => Promise<boolean>
  /** 一次本地探测；提供时 status() 不再分别调用 readHealth/readRegistered。 */
  readLocalStatus?: (explicitPort?: number) => Promise<WindowsLocalStatus>
  readInstallationProcessIds?: () => Promise<number[]>
  writeDeploymentMarker?: () => Promise<void>
  removeDeploymentMarker?: () => Promise<void>
}

export interface WindowsTaskScriptOptions {
  executablePath: string
  hostExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/** Windows Scheduled Task 定义的结构化事实（唯一生成源，覆盖生成器发出的全部字段）。 */
export interface WindowsTaskDefinition {
  taskName: string
  hostExecutablePath: string
  arguments: string
  workingDirectory: string
  runLevel: string
  logonType: string
  triggerAtLogon: boolean
  startWhenAvailable: boolean
  allowStartIfOnBatteries: boolean
  dontStopIfGoingOnBatteries: boolean
  executionTimeLimitZero: boolean
  restartCount: number
  restartIntervalMinutes: number
  description: string
}

/**
 * 由 Task 脚本参数派生结构化定义；generateWindowsTaskScript 与 daemon inspect
 * 的 definition 都从这里来，host 升级时用它比较是否「按需重注册」。
 * userId/triggerUserId 由生成脚本用当前用户动态写入，不入结构化定义。
 */
export function windowsTaskDefinition(options: WindowsTaskScriptOptions): WindowsTaskDefinition {
  return {
    taskName: options.taskName,
    hostExecutablePath: options.hostExecutablePath,
    arguments: '--daemon-host',
    workingDirectory: options.workingDirectory,
    runLevel: 'Limited',
    logonType: 'Interactive',
    triggerAtLogon: true,
    startWhenAvailable: true,
    allowStartIfOnBatteries: true,
    dontStopIfGoingOnBatteries: true,
    executionTimeLimitZero: true,
    restartCount: 3,
    restartIntervalMinutes: 1,
    description: 'BeeCodeAI user daemon',
  }
}

/** 已注册 Scheduled Task 的结构化事实；userId/triggerUserId 由生成器按当前用户动态写入。 */
export interface WindowsRegisteredTaskDefinition extends WindowsTaskDefinition {
  userId: string
  triggerUserId: string
}

/**
 * 读取当前已注册 Task 定义的 PowerShell，字段与 Rust export_task_definition 一致。
 * TimeSpan 用 XmlConvert 解析 ISO 8601——PS 5.1 的 [TimeSpan]'PT0S' 会抛错。
 */
export function generateWindowsTaskDefinitionScript(taskName: string): string {
  const name = quotePowerShell(taskName)
  return `$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName ${name} -ErrorAction SilentlyContinue
if ($null -eq $task) { Write-Output 'null' } else {
  $action = @($task.Actions)[0]
  $trigger = @($task.Triggers)[0]
  $settings = $task.Settings
  $principal = $task.Principal
  [ordered]@{
    taskName = [string]$task.TaskName
    hostExecutablePath = [string]$action.Execute
    arguments = [string]$action.Arguments
    workingDirectory = [string]$action.WorkingDirectory
    runLevel = [string]$principal.RunLevel
    logonType = [string]$principal.LogonType
    triggerAtLogon = [bool]($trigger.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger')
    startWhenAvailable = [bool]$settings.StartWhenAvailable
    allowStartIfOnBatteries = -not [bool]$settings.DisallowStartIfOnBatteries
    dontStopIfGoingOnBatteries = -not [bool]$settings.StopIfGoingOnBatteries
    executionTimeLimitZero = ([System.Xml.XmlConvert]::ToTimeSpan([string]$settings.ExecutionTimeLimit) -eq [TimeSpan]::Zero)
    restartCount = [int]$settings.RestartCount
    restartIntervalMinutes = [int][System.Xml.XmlConvert]::ToTimeSpan([string]$settings.RestartInterval).TotalMinutes
    description = [string]$task.Description
    userId = [string]$principal.UserId
    triggerUserId = [string]$trigger.UserId
  } | ConvertTo-Json -Compress
}`
}

/** 解析 Get-ScheduledTask 导出的当前定义；任务缺失（null）/非对象/解析失败 → null（判为不一致）。 */
export function parseWindowsTaskDefinition(output: string): WindowsRegisteredTaskDefinition | null {
  const trimmed = output.trim()
  if (!trimmed || trimmed === 'null') return null
  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const text = (key: string): string => {
    const field = record[key]
    return typeof field === 'string' ? field : ''
  }
  const boolean = (key: string): boolean => {
    const field = record[key]
    return typeof field === 'boolean' ? field : false
  }
  const number = (key: string): number => {
    const field = record[key]
    return typeof field === 'number' && Number.isFinite(field) ? field : 0
  }
  return {
    taskName: text('taskName'),
    hostExecutablePath: text('hostExecutablePath'),
    arguments: text('arguments'),
    workingDirectory: text('workingDirectory'),
    runLevel: text('runLevel'),
    logonType: text('logonType'),
    triggerAtLogon: boolean('triggerAtLogon'),
    startWhenAvailable: boolean('startWhenAvailable'),
    allowStartIfOnBatteries: boolean('allowStartIfOnBatteries'),
    dontStopIfGoingOnBatteries: boolean('dontStopIfGoingOnBatteries'),
    executionTimeLimitZero: boolean('executionTimeLimitZero'),
    restartCount: number('restartCount'),
    restartIntervalMinutes: number('restartIntervalMinutes'),
    description: text('description'),
    userId: text('userId'),
    triggerUserId: text('triggerUserId'),
  }
}

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

function normalizeWindowsPath(value: string): string {
  return asciiLowercase(value.replaceAll('/', '\\'))
}

function taskUserMatches(currentUser: string, actual: string): boolean {
  if (!actual) return false
  const strip = (value: string): string => {
    const separator = value.lastIndexOf('\\')
    return asciiLowercase(separator >= 0 ? value.slice(separator + 1) : value)
  }
  return currentUser.length > 0 && strip(actual) === strip(currentUser)
}

/**
 * 「按需重注册」判据：覆盖生成器发出的全部字段，语义与 Rust same_task_definition 一致。
 * userId/triggerUserId 由生成器动态写入，故与当前进程用户比较。
 */
export function sameWindowsTaskDefinition(
  expected: WindowsTaskDefinition,
  current: WindowsRegisteredTaskDefinition,
  currentUser: string,
): boolean {
  return (
    normalizeWindowsPath(expected.hostExecutablePath) ===
      normalizeWindowsPath(current.hostExecutablePath) &&
    expected.arguments === current.arguments &&
    normalizeWindowsPath(expected.workingDirectory) ===
      normalizeWindowsPath(current.workingDirectory) &&
    asciiLowercase(expected.runLevel) === asciiLowercase(current.runLevel) &&
    asciiLowercase(expected.logonType) === asciiLowercase(current.logonType) &&
    expected.triggerAtLogon === current.triggerAtLogon &&
    expected.startWhenAvailable === current.startWhenAvailable &&
    expected.allowStartIfOnBatteries === current.allowStartIfOnBatteries &&
    expected.dontStopIfGoingOnBatteries === current.dontStopIfGoingOnBatteries &&
    expected.executionTimeLimitZero === current.executionTimeLimitZero &&
    expected.restartCount === current.restartCount &&
    expected.restartIntervalMinutes === current.restartIntervalMinutes &&
    expected.description === current.description &&
    taskUserMatches(currentUser, current.userId) &&
    taskUserMatches(currentUser, current.triggerUserId)
  )
}

export function generateWindowsTaskScript(options: WindowsTaskScriptOptions): string {
  const definition = windowsTaskDefinition(options)
  const executable = quotePowerShell(definition.hostExecutablePath)
  const workingDirectory = quotePowerShell(definition.workingDirectory)
  const logPath = quotePowerShell(options.logPath)
  const taskName = quotePowerShell(definition.taskName)
  return `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${executable} -Argument '${definition.arguments}' -WorkingDirectory ${workingDirectory}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel ${definition.runLevel}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent ${logPath}) | Out-Null
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'BeeCodeAI user daemon'
Register-ScheduledTask -TaskName ${taskName} -InputObject $task -Force | Out-Null
`
}

export function generateWindowsTaskStateScript(taskName: string): string {
  return `$task = Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq ${quotePowerShell(taskName)} }; if ($task) { $task.State } else { 'Absent' }`
}

// 安装进程集合（daemon / native host 及其子进程）；排除当前进程自身，避免卸载时把自己算作残留。
export function generateWindowsInstallationProcessIdsScript(options: {
  root: string
  excludePid: number
}): string {
  return `$exclude = ${options.excludePid}
$root = [IO.Path]::GetFullPath(${quotePowerShell(options.root)})
$all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
$roots = @($all | Where-Object { $_.ExecutablePath -and [int]$_.ProcessId -ne $exclude -and ([IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq (Join-Path $root 'beecodeai.exe') -or ([IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq (Join-Path $root 'beecodeai-desktop.exe') -and [string]$_.CommandLine -match '--daemon-host')) })
$found = @{}
$queue = [Collections.Generic.Queue[int]]::new()
foreach ($rootProcess in $roots) { $queue.Enqueue([int]$rootProcess.ProcessId) }
while ($queue.Count -gt 0) { $currentPid = $queue.Dequeue(); if ($found.ContainsKey($currentPid)) { continue }; $found[$currentPid] = $true; foreach ($child in $all | Where-Object { [int]$_.ParentProcessId -eq $currentPid }) { $queue.Enqueue([int]$child.ProcessId) } }
@($all | Where-Object { $found.ContainsKey([int]$_.ProcessId) } | ForEach-Object { $_.ProcessId })`
}

function defaultPowerShell(): (script: string) => Promise<string> {
  return async (script) => {
    const { execFile } = await import('node:child_process')
    const execFileAsync = promisify(execFile)
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const result = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ])
    return result.stdout
  }
}

function defaultPowerShellFollow(): (script: string) => Promise<void> {
  return async (script) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { stdio: 'inherit' },
      )
      child.once('error', reject)
      child.once('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`PowerShell logs exited with code ${code ?? 'unknown'}`))
      })
    })
  }
}

export function createWindowsDaemonService(
  installRoot: string,
  home: string,
  deployment: string,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
): WindowsDaemonService {
  const root = installRoot
  const executablePath = `${root}\\beecodeai.exe`
  const hostExecutablePath = `${root}\\beecodeai-desktop.exe`
  const logPath = `${root}\\logs\\daemon.log`
  const taskName = windowsTaskName(deployment)
  const probePublishedStatus = async (): Promise<Record<string, unknown> | null> =>
    (await probeDaemonStatus({ deployment, home, fetchImpl }))?.body ?? null
  return new WindowsDaemonService({
    executablePath,
    hostExecutablePath,
    workingDirectory: root,
    logPath,
    taskName,
    runPowerShell: defaultPowerShell(),
    runPowerShellFollow: defaultPowerShellFollow(),
    readTaskState: async () => {
      if (process.platform !== 'win32') return 'Unknown'
      const output = await defaultPowerShell()(generateWindowsTaskStateScript(taskName))
      const state = output.trim()
      return ['Absent', 'Disabled', 'Queued', 'Ready', 'Running'].includes(state)
        ? (state as WindowsTaskState)
        : 'Unknown'
    },
    readTaskStatus: async () => {
      if (process.platform !== 'win32')
        return { state: 'Unknown' as WindowsTaskState, enabled: false }
      const output = await defaultPowerShell()(
        `$task = Get-ScheduledTask -TaskName ${quotePowerShell(taskName)} -ErrorAction SilentlyContinue\n` +
          `if ($null -eq $task) { 'Absent|False' } else { ([string]$task.State) + '|' + ([string][bool]$task.Settings.Enabled) }`,
      )
      const [rawState, rawEnabled] = output.trim().split('|')
      const state = ['Absent', 'Disabled', 'Queued', 'Ready', 'Running'].includes(rawState ?? '')
        ? (rawState as WindowsTaskState)
        : 'Unknown'
      return { state, enabled: rawEnabled?.trim() === 'True' }
    },
    readHealth: async () => (await probePublishedStatus()) !== null,
    readLocalStatus: async (explicitPort?: number) => {
      const published =
        explicitPort === undefined ? readDeploymentRuntimeState(deployment, home) : null
      const port = explicitPort ?? published?.port
      if (port === undefined) {
        return { ...EMPTY_LOCAL_STATUS, portError: '运行端口未发布（daemon.runtime.json 不存在）' }
      }
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
          signal: AbortSignal.timeout(1500),
        })
        if (!response.ok) {
          return { ...EMPTY_LOCAL_STATUS, port, httpStatus: response.status }
        }
        const body = (await response.json()) as Record<string, unknown>
        if (published && body.instanceId !== published.instanceId) {
          return { ...EMPTY_LOCAL_STATUS, port, portError: '运行端口已过期（instanceId 不匹配）' }
        }
        return { ...EMPTY_LOCAL_STATUS, body, port }
      } catch (error) {
        return {
          ...EMPTY_LOCAL_STATUS,
          port,
          httpError: error instanceof Error ? error.message : String(error),
        }
      }
    },
    readInstallationProcessIds: async () => {
      if (process.platform !== 'win32') return []
      const script = generateWindowsInstallationProcessIdsScript({
        root: installRoot,
        excludePid: process.pid,
      })
      const output = await defaultPowerShell()(script)
      return output
        .split(/\r?\n/u)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
    },
    writeDeploymentMarker: async () => {
      await writeFile(join(root, 'deployment'), deployment, 'utf8')
    },
    removeDeploymentMarker: async () => {
      await rm(join(root, 'deployment'), { force: true })
    },
  })
}

export class WindowsDaemonService {
  constructor(private readonly dependencies: WindowsDaemonServiceDependencies) {}

  async install(
    options: { start?: boolean; waitForHealth?: boolean; enable?: boolean } = {},
  ): Promise<WindowsDaemonServiceResult> {
    await mkdir(this.dependencies.workingDirectory, { recursive: true })
    const taskOptions: WindowsTaskScriptOptions = {
      executablePath: this.dependencies.executablePath,
      hostExecutablePath: this.dependencies.hostExecutablePath,
      workingDirectory: this.dependencies.workingDirectory,
      logPath: this.dependencies.logPath,
      taskName: this.dependencies.taskName,
    }
    const taskState = await this.dependencies.readTaskState()
    const taskRegistered =
      taskState === 'Absent' ||
      (taskState !== 'Unknown' && !(await this.taskDefinitionMatches(taskOptions)))
    if (taskRegistered) {
      // 先停再注册，避免对 Running task 强制写任务定义。
      if (taskState === 'Running') await this.stop()
      await this.dependencies.runPowerShell(generateWindowsTaskScript(taskOptions))
    }
    if (this.dependencies.writeDeploymentMarker) {
      await this.dependencies.writeDeploymentMarker()
    }
    if (options.start === false) {
      await this.stopIfInstalled()
      if (options.enable) {
        // 安装不启动，但有有效配置时保持任务启用：下一次登录 / 桌面端 daemon start 会拉起。
        await this.dependencies.runPowerShell(
          `Enable-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction Stop | Out-Null`,
        )
        return { service: this.dependencies.taskName, active: false, taskRegistered }
      }
      return { ...(await this.disable()), taskRegistered }
    }
    const result = await this.restart()
    if (options.waitForHealth !== false) await this.waitForHealth()
    return { ...result, taskRegistered }
  }

  /**
   * 已注册任务定义是否与本次安装期望一致；读不到/解析失败/任务缺失一律按不一致处理（保守重注册），
   * 与 Rust hostSync 的 changed 语义一致。
   */
  private async taskDefinitionMatches(options: WindowsTaskScriptOptions): Promise<boolean> {
    const expected = windowsTaskDefinition(options)
    let output: string
    try {
      output = await this.dependencies.runPowerShell(
        generateWindowsTaskDefinitionScript(options.taskName),
      )
    } catch {
      return false
    }
    const current = parseWindowsTaskDefinition(output)
    return (
      current !== null && sameWindowsTaskDefinition(expected, current, process.env.USERNAME ?? '')
    )
  }

  /** 等待本机 daemon 健康（进程起来后仍可能短暂不可用）。 */
  async waitForHealth(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await this.dependencies.readHealth()) return
      if (Date.now() >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error(
      `Windows daemon did not become healthy within ${Math.round(timeoutMs / 1000)} seconds`,
    )
  }

  async start(): Promise<WindowsDaemonServiceResult> {
    return this.startTask()
  }

  async stop(): Promise<WindowsDaemonServiceResult> {
    // 一个 PowerShell 进程内完成「Running 才停 + 等任务退出」，避免 Node 轮询反复冷启动 PowerShell。
    await this.dependencies.runPowerShell(
      `$task = Get-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction SilentlyContinue\n` +
        `if ($null -ne $task -and [string]$task.State -eq 'Running') {\n` +
        `  Stop-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction SilentlyContinue\n` +
        `  for ($i = 0; $i -lt 60; $i++) {\n` +
        `    Start-Sleep -Milliseconds 250\n` +
        `    $current = Get-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction SilentlyContinue\n` +
        `    if ($null -eq $current -or [string]$current.State -ne 'Running') { break }\n` +
        `  }\n` +
        `}`,
    )
    // 任务停了但进程还在：用安装目录进程树强杀兜底。
    const leftovers = (await this.dependencies.readInstallationProcessIds?.()) ?? []
    if (leftovers.length > 0) {
      await this.dependencies.runPowerShell(
        `Stop-Process -Id ${leftovers.join(',')} -Force -ErrorAction SilentlyContinue`,
      )
    }
    // 之后只等本地 HTTP 健康（不再触发 PowerShell）。
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!(await this.dependencies.readHealth())) {
        return { service: this.dependencies.taskName, active: false }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('Windows daemon did not stop within 10 seconds')
  }

  async disable(): Promise<WindowsDaemonServiceResult> {
    await this.dependencies.runPowerShell(
      `Disable-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction Stop`,
    )
    return { service: this.dependencies.taskName, active: false }
  }

  async restart(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    return this.startTask()
  }

  async uninstall(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    // Unregister-ScheduledTask 同步生效，进程已由 stop 清掉；这里只做一次兜底扫描与强杀，
    // 不再逐轮冷启动 PowerShell。
    await this.dependencies.runPowerShell(
      `Unregister-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -Confirm:$false -ErrorAction Stop`,
    )
    // Unregister 通常同步生效；任务态只在 Scheduler 滞后时才重试，进程扫描不再逐轮执行。
    let taskState = await this.dependencies.readTaskState()
    for (let attempt = 0; attempt < 20 && taskState !== 'Absent'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      taskState = await this.dependencies.readTaskState()
    }
    const leftovers = (await this.dependencies.readInstallationProcessIds?.()) ?? []
    if (leftovers.length > 0) {
      await this.dependencies.runPowerShell(
        `Stop-Process -Id ${leftovers.join(',')} -Force -ErrorAction SilentlyContinue`,
      )
      const remaining = (await this.dependencies.readInstallationProcessIds?.()) ?? []
      if (remaining.length > 0) {
        throw new Error('Windows daemon task did not unregister within 2 seconds')
      }
    }
    if (taskState !== 'Absent') {
      throw new Error('Windows daemon task did not unregister within 2 seconds')
    }
    if (this.dependencies.removeDeploymentMarker) {
      await this.dependencies.removeDeploymentMarker()
    }
    return { service: this.dependencies.taskName, active: false }
  }

  async status(options: { explicitPort?: number } = {}): Promise<WindowsDaemonServiceStatus> {
    const taskStatus = this.dependencies.readTaskStatus
      ? await this.dependencies.readTaskStatus()
      : undefined
    const taskState = taskStatus?.state ?? (await this.dependencies.readTaskState())
    const localStatus = this.dependencies.readLocalStatus
      ? await this.dependencies.readLocalStatus(options.explicitPort)
      : EMPTY_LOCAL_STATUS
    const health = this.dependencies.readLocalStatus
      ? localStatus.body !== null
      : await this.dependencies.readHealth()
    const registered = this.dependencies.readLocalStatus
      ? registerStateFrom(localStatus.body) === 'registered'
      : this.dependencies.readRegistered
        ? await this.dependencies.readRegistered()
        : false
    return {
      service: this.dependencies.taskName,
      active: taskState === 'Running' && health && registered,
      mode: 'scheduled-task',
      enabled: taskStatus
        ? taskStatus.enabled
        : taskState !== 'Unknown' &&
            taskState !== 'Absent' &&
            this.dependencies.readTaskEnabled &&
            process.platform === 'win32'
          ? await this.dependencies.readTaskEnabled()
          : taskState !== 'Disabled' && taskState !== 'Unknown',
      taskState,
      health,
      registered,
      localStatus,
    }
  }

  async logs(lines = '50', follow = false): Promise<string> {
    const followOption = follow ? ' -Wait' : ''
    const script = `Get-Content -LiteralPath ${quotePowerShell(this.dependencies.logPath)} -Tail ${Number(lines)}${followOption}`
    if (follow) {
      if (!this.dependencies.runPowerShellFollow) {
        throw new Error('Windows log follow is unavailable in this service backend')
      }
      await this.dependencies.runPowerShellFollow(script)
      return ''
    }
    return this.dependencies.runPowerShell(script)
  }

  private async stopIfInstalled(): Promise<void> {
    const state = await this.dependencies.readTaskState()
    if (state !== 'Absent') await this.stop()
  }

  private async startTask(): Promise<WindowsDaemonServiceResult> {
    await this.dependencies.runPowerShell(
      `Enable-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction Stop | Out-Null\n` +
        `Start-ScheduledTask -TaskName ${quotePowerShell(this.dependencies.taskName)} -ErrorAction Stop`,
    )
    return { service: this.dependencies.taskName, active: true }
  }
}

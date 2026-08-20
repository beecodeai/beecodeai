import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'

export const WINDOWS_TASK_NAME = 'BeeCodeAI Daemon v6'

export type WindowsTaskState = 'Unknown' | 'Absent' | 'Disabled' | 'Queued' | 'Ready' | 'Running'

export interface WindowsDaemonServiceResult {
  service: typeof WINDOWS_TASK_NAME
  active: boolean
}

export interface WindowsDaemonServiceStatus extends WindowsDaemonServiceResult {
  mode: 'scheduled-task'
  enabled: boolean
  taskState: WindowsTaskState
  health: boolean
  registered: boolean
}

export interface WindowsDaemonServiceDependencies {
  executablePath: string
  hostExecutablePath: string
  workingDirectory: string
  logPath: string
  runPowerShell: (script: string) => Promise<string>
  runPowerShellFollow?: (script: string) => Promise<void>
  readTaskState: () => Promise<WindowsTaskState>
  readTaskEnabled?: () => Promise<boolean>
  readHealth: () => Promise<boolean>
  readRegistered?: () => Promise<boolean>
  readInstallationProcessIds?: () => Promise<number[]>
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

export function generateWindowsTaskScript(options: WindowsTaskScriptOptions): string {
  const executable = quotePowerShell(options.hostExecutablePath)
  const workingDirectory = quotePowerShell(options.workingDirectory)
  const logPath = quotePowerShell(options.logPath)
  const taskName = quotePowerShell(options.taskName)
  return `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${executable} -Argument '--daemon-host' -WorkingDirectory ${workingDirectory}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
New-Item -ItemType Directory -Force -Path (Split-Path -Parent ${logPath}) | Out-Null
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'BeeCodeAI user daemon'
Register-ScheduledTask -TaskName ${taskName} -InputObject $task -Force | Out-Null
`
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
  executablePath: string,
  home: string,
  hostExecutablePath = `${process.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\BeeCodeAI\\beecodeai-desktop.exe`,
): WindowsDaemonService {
  const root = `${process.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\BeeCodeAI`
  const logPath = `${root}\\logs\\daemon.log`
  return new WindowsDaemonService({
    executablePath,
    hostExecutablePath,
    workingDirectory: root,
    logPath,
    runPowerShell: defaultPowerShell(),
    runPowerShellFollow: defaultPowerShellFollow(),
    readTaskState: async () => {
      if (process.platform !== 'win32') return 'Unknown'
      const output = await defaultPowerShell()(
        `try { (Get-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop).State } ` +
          `catch { if ($_.Exception.Message -match 'cannot find|not exist|not found|0x80070002') { 'Absent' } else { throw } }`,
      )
      const state = output.trim()
      return ['Absent', 'Disabled', 'Queued', 'Ready', 'Running'].includes(state)
        ? (state as WindowsTaskState)
        : 'Unknown'
    },
    readTaskEnabled: async () => {
      if (process.platform !== 'win32') return false
      const output = await defaultPowerShell()(
        `$task = Get-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop\n` +
          `$task.Settings.Enabled`,
      )
      return output.trim() === 'True'
    },
    readHealth: async () => {
      try {
        const response = await fetch('http://127.0.0.1:9690/api/daemon/status', {
          signal: AbortSignal.timeout(1500),
        })
        return response.ok
      } catch {
        return false
      }
    },
    readRegistered: async () => {
      try {
        const response = await fetch('http://127.0.0.1:9690/api/daemon/status', {
          signal: AbortSignal.timeout(1500),
        })
        if (!response.ok) return false
        const body = (await response.json()) as {
          computerControl?: { register?: { state?: string } }
        }
        return body.computerControl?.register?.state === 'registered'
      } catch {
        return false
      }
    },
    readInstallationProcessIds: async () => {
      if (process.platform !== 'win32') return []
      const root = `${process.env.LOCALAPPDATA ?? ''}\\BeeCodeAI`
      const script = `$root = [IO.Path]::GetFullPath(${quotePowerShell(root)})
$all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
$roots = @($all | Where-Object { $_.ExecutablePath -and ([IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq (Join-Path $root 'beecodeai.exe') -or [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq (Join-Path $root 'beecodeai-desktop.exe')) })
$found = @{}
$queue = [Collections.Generic.Queue[int]]::new()
foreach ($rootProcess in $roots) { $queue.Enqueue([int]$rootProcess.ProcessId) }
while ($queue.Count -gt 0) { $currentPid = $queue.Dequeue(); if ($found.ContainsKey($currentPid)) { continue }; $found[$currentPid] = $true; foreach ($child in $all | Where-Object { [int]$_.ParentProcessId -eq $currentPid }) { $queue.Enqueue([int]$child.ProcessId) } }
@($all | Where-Object { $found.ContainsKey([int]$_.ProcessId) } | ForEach-Object { $_.ProcessId })`
      const output = await defaultPowerShell()(script)
      return output
        .split(/\r?\n/u)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
    },
  })
}

export class WindowsDaemonService {
  constructor(private readonly dependencies: WindowsDaemonServiceDependencies) {}

  async install(): Promise<WindowsDaemonServiceResult> {
    await mkdir(this.dependencies.workingDirectory, { recursive: true })
    await this.dependencies.runPowerShell(
      generateWindowsTaskScript({
        executablePath: this.dependencies.executablePath,
        hostExecutablePath: this.dependencies.hostExecutablePath,
        workingDirectory: this.dependencies.workingDirectory,
        logPath: this.dependencies.logPath,
        taskName: WINDOWS_TASK_NAME,
      }),
    )
    return this.restart()
  }

  async start(): Promise<WindowsDaemonServiceResult> {
    const script =
      `Enable-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop\n` +
      `$run = Start-Process -FilePath 'schtasks.exe' -ArgumentList @('/Run', '/TN', ${quotePowerShell(WINDOWS_TASK_NAME)}) -WindowStyle Hidden -Wait -PassThru\n` +
      `if ($run.ExitCode -ne 0) { throw \"schtasks.exe failed with exit code $($run.ExitCode)\" }`
    await this.dependencies.runPowerShell(script)
    return { service: WINDOWS_TASK_NAME, active: true }
  }

  async stop(): Promise<WindowsDaemonServiceResult> {
    const frozenProcessIds = this.dependencies.readInstallationProcessIds
      ? (await this.dependencies.readInstallationProcessIds()).filter((pid) => pid !== process.pid)
      : []
    await this.dependencies.runPowerShell(
      `$task = Get-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction SilentlyContinue\n` +
        `if ($null -ne $task) { Stop-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop }`,
    )
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const taskState = await this.dependencies.readTaskState()
      const health = await this.dependencies.readHealth()
      const remainingProcessIds = this.dependencies.readInstallationProcessIds
        ? await this.dependencies.readInstallationProcessIds()
        : []
      const frozenRemain = remainingProcessIds.some((pid) => frozenProcessIds.includes(pid))
      if (taskState !== 'Running' && !health && !frozenRemain) {
        return { service: WINDOWS_TASK_NAME, active: false }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('Windows daemon task did not stop within 12 seconds')
  }

  async disable(): Promise<WindowsDaemonServiceResult> {
    await this.dependencies.runPowerShell(
      `Disable-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop`,
    )
    return { service: WINDOWS_TASK_NAME, active: false }
  }

  async restart(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    return this.start()
  }

  async uninstall(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    await this.dependencies.runPowerShell(
      `Unregister-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -Confirm:$false -ErrorAction Stop`,
    )
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const taskState = await this.dependencies.readTaskState()
      const processIds = this.dependencies.readInstallationProcessIds
        ? await this.dependencies.readInstallationProcessIds()
        : []
      if (taskState === 'Absent' && processIds.length === 0) {
        return { service: WINDOWS_TASK_NAME, active: false }
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('Windows daemon task did not unregister within 2 seconds')
  }

  async status(): Promise<WindowsDaemonServiceStatus> {
    const taskState = await this.dependencies.readTaskState()
    const health = await this.dependencies.readHealth()
    const registered = this.dependencies.readRegistered
      ? await this.dependencies.readRegistered()
      : false
    return {
      service: WINDOWS_TASK_NAME,
      active: taskState === 'Running' && health && registered,
      mode: 'scheduled-task',
      enabled:
        taskState !== 'Unknown' &&
        taskState !== 'Absent' &&
        this.dependencies.readTaskEnabled &&
        process.platform === 'win32'
          ? await this.dependencies.readTaskEnabled()
          : taskState !== 'Disabled' && taskState !== 'Unknown',
      taskState,
      health,
      registered,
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
}

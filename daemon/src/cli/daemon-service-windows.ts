import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const WINDOWS_TASK_NAME = 'BeeCodeAI Daemon v6'

export type WindowsTaskState = 'Unknown' | 'Disabled' | 'Queued' | 'Ready' | 'Running'

export interface WindowsDaemonServiceResult {
  service: typeof WINDOWS_TASK_NAME
  active: boolean
}

export interface WindowsDaemonServiceStatus extends WindowsDaemonServiceResult {
  mode: 'scheduled-task'
  taskState: WindowsTaskState
  health: boolean
}

export interface WindowsDaemonServiceDependencies {
  executablePath: string
  workingDirectory: string
  logPath: string
  runPowerShell: (script: string) => Promise<string>
  readTaskState: () => Promise<WindowsTaskState>
  readHealth: () => Promise<boolean>
}

export interface WindowsTaskScriptOptions {
  executablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
}

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export function generateWindowsTaskScript(options: WindowsTaskScriptOptions): string {
  const executable = quotePowerShell(options.executablePath)
  const workingDirectory = quotePowerShell(options.workingDirectory)
  const logPath = quotePowerShell(options.logPath)
  const taskName = quotePowerShell(options.taskName)
  return `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${executable} -Argument 'daemon run' -WorkingDirectory ${workingDirectory}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$env:BEECODEAI_ENV = 'v6'
$env:BUN_FEATURE_FLAG_NO_ORPHANS = '1'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent ${logPath}) | Out-Null
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'BeeCodeAI user daemon'
Register-ScheduledTask -TaskName ${taskName} -InputObject $task -Force | Out-Null
`
}

function defaultPowerShell(): (script: string) => Promise<string> {
  return async (script) => {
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

export function createWindowsDaemonService(
  executablePath: string,
  home: string,
): WindowsDaemonService {
  const root = `${home}\\AppData\\Local\\BeeCodeAI`
  const logPath = `${root}\\logs\\daemon.log`
  return new WindowsDaemonService({
    executablePath,
    workingDirectory: root,
    logPath,
    runPowerShell: defaultPowerShell(),
    readTaskState: async () => {
      try {
        const output = await defaultPowerShell()(
          `$task = Get-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction Stop\n` +
            `$task.State`,
        )
        const state = output.trim()
        return ['Unknown', 'Disabled', 'Queued', 'Ready', 'Running'].includes(state)
          ? (state as WindowsTaskState)
          : 'Unknown'
      } catch {
        return 'Unknown'
      }
    },
    readHealth: async () => {
      try {
        const response = await fetch('http://127.0.0.1:9690/api/daemon/computer/health', {
          signal: AbortSignal.timeout(1500),
        })
        return response.ok
      } catch {
        return false
      }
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
        workingDirectory: this.dependencies.workingDirectory,
        logPath: this.dependencies.logPath,
        taskName: WINDOWS_TASK_NAME,
      }),
    )
    return this.restart()
  }

  async start(): Promise<WindowsDaemonServiceResult> {
    await this.dependencies.runPowerShell(
      `Start-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)}`,
    )
    return { service: WINDOWS_TASK_NAME, active: true }
  }

  async stop(): Promise<WindowsDaemonServiceResult> {
    await this.dependencies.runPowerShell(
      `$task = Get-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction SilentlyContinue\n` +
        `if ($null -ne $task) { Stop-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -ErrorAction SilentlyContinue }`,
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
      `Unregister-ScheduledTask -TaskName ${quotePowerShell(WINDOWS_TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue`,
    )
    return { service: WINDOWS_TASK_NAME, active: false }
  }

  async status(): Promise<WindowsDaemonServiceStatus> {
    const taskState = await this.dependencies.readTaskState()
    const health = await this.dependencies.readHealth()
    return {
      service: WINDOWS_TASK_NAME,
      active: taskState === 'Running' && health,
      mode: 'scheduled-task',
      taskState,
      health,
    }
  }

  async logs(lines = '50', follow = false): Promise<void> {
    const followOption = follow ? ' -Wait' : ''
    await this.dependencies.runPowerShell(
      `Get-Content -LiteralPath ${quotePowerShell(this.dependencies.logPath)} -Tail ${Number(lines)}${followOption}`,
    )
  }

  private async stopIfInstalled(): Promise<void> {
    const state = await this.dependencies.readTaskState()
    if (state !== 'Unknown') await this.stop()
  }
}

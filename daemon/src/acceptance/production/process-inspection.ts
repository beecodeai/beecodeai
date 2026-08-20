import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface WindowsProcessRecord {
  pid: number
  parentPid: number
  commandLine: string
}

export async function listWindowsProcesses(): Promise<WindowsProcessRecord[]> {
  const script =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { maxBuffer: 4 * 1024 * 1024 },
  )
  if (!stdout.trim()) return []
  const parsed: unknown = JSON.parse(stdout)
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return []
    const value = row as Record<string, unknown>
    const pid = Number(value.ProcessId)
    const parentPid = Number(value.ParentProcessId)
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) return []
    return [
      {
        pid,
        parentPid,
        commandLine: typeof value.CommandLine === 'string' ? value.CommandLine : '',
      },
    ]
  })
}

export async function killWindowsProcessTree(pid: number): Promise<void> {
  await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { maxBuffer: 64 * 1024 })
}

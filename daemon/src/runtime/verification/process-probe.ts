import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface ProcessParent {
  readonly pid: number
  readonly parentPid: number
}

export interface RuntimeVerificationProbe {
  readonly command: string
  readonly scriptPath: string
  waitStarted(timeoutMs: number): Promise<number>
  captureTree(): number[]
  waitStopped(pids: readonly number[], timeoutMs: number): Promise<boolean>
}

export function collectDescendantPids(
  rootPid: number,
  processes: readonly ProcessParent[],
): number[] {
  const descendants = new Set([rootPid])
  let changed = true
  while (changed) {
    changed = false
    for (const process of processes) {
      if (!descendants.has(process.pid) && descendants.has(process.parentPid)) {
        descendants.add(process.pid)
        changed = true
      }
    }
  }
  return [...descendants].sort((left, right) => left - right)
}

export function createRuntimeVerificationProbe(options: {
  readonly workdir: string
  readonly nonce: string
  readonly durationSeconds: number
  readonly platform?: NodeJS.Platform
  readonly readProcesses?: () => ProcessParent[]
}): RuntimeVerificationProbe {
  const platform = options.platform ?? process.platform
  const readProcesses = options.readProcesses ?? (() => readProcessParents(platform))
  const stem = `.beecodeai-runtime-probe-${options.nonce}`
  const markerPath = join(options.workdir, `${stem}.started`)
  const pidPath = join(options.workdir, `${stem}.pid`)
  const windows = platform === 'win32'
  const scriptPath = join(options.workdir, `${stem}${windows ? '.ps1' : '.sh'}`)
  if (windows) {
    writeFileSync(
      scriptPath,
      [
        `$PID | Set-Content -NoNewline -LiteralPath '${escapePowerShell(pidPath)}'`,
        `'${escapePowerShell(options.nonce)}' | Set-Content -NoNewline -LiteralPath '${escapePowerShell(markerPath)}'`,
        `Start-Sleep -Seconds ${options.durationSeconds}`,
      ].join('\r\n'),
    )
  } else {
    writeFileSync(
      scriptPath,
      [
        '#!/bin/sh',
        `printf '%s' "$$" > '${escapePosix(pidPath)}'`,
        `printf '%s' '${escapePosix(options.nonce)}' > '${escapePosix(markerPath)}'`,
        `sleep ${options.durationSeconds}`,
      ].join('\n'),
    )
    chmodSync(scriptPath, 0o700)
  }

  const readRootPid = () => Number(readFileSync(pidPath, 'utf8').trim())
  return {
    command: windows
      ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"`
      : `'${escapePosix(scriptPath)}'`,
    scriptPath,
    waitStarted: async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (existsSync(markerPath) && existsSync(pidPath)) {
          const pid = readRootPid()
          if (
            Number.isSafeInteger(pid) &&
            pid > 0 &&
            (windows || collectDescendantPids(pid, readProcesses()).length > 1)
          ) {
            return pid
          }
        }
        await sleep(100)
      }
      throw new Error(`Timed out waiting for verification probe ${options.nonce} to start`)
    },
    captureTree: () => collectDescendantPids(readRootPid(), readProcesses()),
    waitStopped: async (pids, timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      while (pids.some(isPidAlive) && Date.now() < deadline) await sleep(100)
      return pids.every((pid) => !isPidAlive(pid))
    },
  }
}

function readProcessParents(platform: NodeJS.Platform): ProcessParent[] {
  if (platform === 'win32') {
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId | ConvertTo-Csv -NoTypeInformation',
      ],
      { encoding: 'utf8' },
    )
    return output
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.replaceAll('"', '').split(',').map(Number))
      .filter((values) => values.length === 2 && values.every(Number.isSafeInteger))
      .map(([pid, parentPid]) => ({ pid, parentPid }))
  }
  const executable = platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps'
  return execFileSync(executable, ['-axo', 'pid=,ppid='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((values) => values.length === 2 && values.every(Number.isSafeInteger))
    .map(([pid, parentPid]) => ({ pid, parentPid }))
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function escapePosix(value: string): string {
  return value.replaceAll("'", "'\\''")
}

function escapePowerShell(value: string): string {
  return value.replaceAll("'", "''")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

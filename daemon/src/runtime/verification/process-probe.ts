import { execFileSync } from 'node:child_process'

export interface ProcessParent {
  readonly pid: number
  readonly parentPid: number
}

export interface RuntimeVerificationProcessObserver {
  waitForNewDescendants(timeoutMs: number): Promise<number[]>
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

export function createRuntimeVerificationProcessObserver(options: {
  readonly rootPid: number
  readonly platform?: NodeJS.Platform
  readonly readProcesses?: () => ProcessParent[]
}): RuntimeVerificationProcessObserver {
  const platform = options.platform ?? process.platform
  const readProcesses = options.readProcesses ?? (() => readProcessParents(platform))
  const baseline = new Set(collectDescendantPids(options.rootPid, readProcesses()))

  const currentNewDescendants = () =>
    collectDescendantPids(options.rootPid, readProcesses()).filter((pid) => !baseline.has(pid))

  return {
    waitForNewDescendants: async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      let previous = ''
      while (Date.now() < deadline) {
        const current = currentNewDescendants()
        const key = current.join(',')
        if (current.length > 0 && key === previous) return current
        previous = key
        await sleep(100)
      }
      throw new Error('Timed out waiting for the Runtime command process to start')
    },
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
      { encoding: 'utf8', windowsHide: true },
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

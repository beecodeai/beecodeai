import { type ChildProcess, execFileSync, type SpawnOptions, spawn } from 'node:child_process'
import type { WorkerChild } from './runtime-worker-supervisor'

type SpawnWorker = (command: string, args: string[], options: SpawnOptions) => ChildProcess

interface SpawnWorkerProcessTreeOptions extends SpawnOptions {
  platform?: NodeJS.Platform
  spawnImpl?: SpawnWorker
  killImpl?: typeof process.kill
}

export function spawnWorkerProcessTree(
  command: string,
  args: string[],
  options: SpawnWorkerProcessTreeOptions,
): WorkerChild {
  const {
    platform = process.platform,
    spawnImpl = spawn as SpawnWorker,
    killImpl = process.kill,
    ...spawnOptions
  } = options
  const windowsHost = platform === 'win32' ? resolveWindowsHost(command) : command
  const windowsArgs = platform === 'win32' ? ['--worker-host', '--', command, ...args] : args
  const child = spawnImpl(windowsHost, windowsArgs, {
    ...spawnOptions,
    env: {
      ...(spawnOptions.env ?? process.env),
      ...(platform === 'win32' ? {} : { BUN_FEATURE_FLAG_NO_ORPHANS: '1' }),
    },
    detached: platform !== 'win32',
  })
  const killChild = child.kill.bind(child)
  child.kill = (signal) => {
    if (platform === 'win32' || child.pid === undefined) return killChild(signal)
    try {
      killImpl(-child.pid, signal)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      return killChild(signal)
    }
  }
  return child
}

function resolveWindowsHost(command: string): string {
  const separator = Math.max(command.lastIndexOf('\\'), command.lastIndexOf('/'))
  return `${command.slice(0, separator + 1)}beecodeai-desktop.exe`
}

export interface ProcessTableEntry {
  pid: number
  parentPid: number
  processGroupId: number
}

interface InterruptDescendantProcessGroupsOptions {
  platform?: NodeJS.Platform
  rootPid?: number
  rootProcessGroupId?: number
  processTable?: ProcessTableEntry[]
  signalGroupImpl?: (processGroupId: number) => void
}

function signalProcessGroup(processGroupId: number): void {
  execFileSync('/bin/kill', ['-TERM', `-${processGroupId}`], { stdio: 'ignore' })
}

function readProcessTable(platform: NodeJS.Platform): ProcessTableEntry[] {
  const executable = platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps'
  const output = execFileSync(executable, ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' })
  return output
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(
      (values): values is [number, number, number] =>
        values.length === 3 && values.every((value) => Number.isSafeInteger(value) && value >= 0),
    )
    .map(([pid, parentPid, processGroupId]) => ({ pid, parentPid, processGroupId }))
}

export function interruptDescendantProcessGroups(
  options: InterruptDescendantProcessGroupsOptions = {},
): void {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return
  const rootPid = options.rootPid ?? process.pid
  const processTable = options.processTable ?? readProcessTable(platform)
  const rootProcessGroupId =
    options.rootProcessGroupId ??
    processTable.find((entry) => entry.pid === rootPid)?.processGroupId
  if (!rootProcessGroupId) return

  const descendants = new Set([rootPid])
  let changed = true
  while (changed) {
    changed = false
    for (const entry of processTable) {
      if (!descendants.has(entry.pid) && descendants.has(entry.parentPid)) {
        descendants.add(entry.pid)
        changed = true
      }
    }
  }

  const groups = new Set(
    processTable
      .filter(
        (entry) =>
          entry.pid !== rootPid &&
          descendants.has(entry.pid) &&
          entry.processGroupId > 0 &&
          entry.processGroupId !== rootProcessGroupId,
      )
      .map((entry) => entry.processGroupId),
  )
  const signalGroupImpl = options.signalGroupImpl ?? signalProcessGroup
  for (const group of groups) {
    try {
      signalGroupImpl(group)
    } catch (error) {
      const status = (error as NodeJS.ErrnoException & { status?: number }).status
      if (status !== 1) throw error
    }
  }
}

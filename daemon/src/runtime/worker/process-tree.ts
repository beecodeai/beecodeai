import { type ChildProcess, execFileSync, type SpawnOptions, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkerChild } from './runtime-worker-supervisor'

type SpawnWorker = (command: string, args: string[], options: SpawnOptions) => ChildProcess

interface SpawnWorkerProcessTreeOptions extends SpawnOptions {
  platform?: NodeJS.Platform
  spawnImpl?: SpawnWorker
  killImpl?: typeof process.kill
  /** Windows host 候选存在性判定；缺省 existsSync，测试可注入。 */
  hostPathExists?: (path: string) => boolean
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
    hostPathExists = existsSync,
    ...spawnOptions
  } = options
  const spawnEnv = spawnOptions.env ?? process.env
  const windowsHost =
    platform === 'win32' ? resolveWindowsHost(command, spawnEnv, hostPathExists) : command
  const windowsArgs = platform === 'win32' ? ['--worker-host', '--', command, ...args] : args
  const child = spawnImpl(windowsHost, windowsArgs, {
    ...spawnOptions,
    env: {
      ...spawnEnv,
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

/**
 * 解析 Windows worker host：BEECODEAI_HOST_BINARY → BEECODEAI_ENV 派生 Velopack current
 * （%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe）→ 旧同目录；
 * 都取不到明确报错，不静默起错 host（父提案 §4.5）。
 */
function resolveWindowsHost(
  command: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string {
  const explicit = env.BEECODEAI_HOST_BINARY?.trim()
  if (explicit && exists(explicit)) return explicit
  const deployment = env.BEECODEAI_ENV?.trim()
  const localAppData = env.LOCALAPPDATA
  if (deployment && localAppData) {
    const fixed = join(
      localAppData,
      `BeeCodeAI-Desktop-${deployment}`,
      'current',
      'beecodeai-desktop.exe',
    )
    if (exists(fixed)) return fixed
  }
  const separator = Math.max(command.lastIndexOf('\\'), command.lastIndexOf('/'))
  const legacy = `${command.slice(0, separator + 1)}beecodeai-desktop.exe`
  if (exists(legacy)) return legacy
  throw new Error(
    `无法解析 Windows worker host：已尝试 BEECODEAI_HOST_BINARY、Velopack current、${legacy}`,
  )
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

import { type ChildProcess, execFileSync, type SpawnOptions, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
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
    const fixed = win32.join(
      localAppData,
      `BeeCodeAI-Desktop-${deployment}`,
      'current',
      'beecodeai-desktop.exe',
    )
    if (exists(fixed)) return fixed
  }
  const legacy = win32.join(win32.dirname(command), 'beecodeai-desktop.exe')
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

interface InterruptDescendantProcessesOptions {
  platform?: NodeJS.Platform
  rootPid?: number
  /** root 必须仍挂在该 ppid 下；避免 root 崩溃后 pid 被复用而误杀无关进程。 */
  rootParentPid?: number
  /**
   * 保留 root 的直接子进程（例如 codex.js wrapper fork 出的真正 app-server），
   * 只清理更深一层的工具/命令后代。
   */
  preserveDirectChildren?: boolean
  /** 进程快照；提供后不再读取真实进程表。测试注入。 */
  processTable?: ProcessTableEntry[]
  /** 进程表读取；测试注入。 */
  readProcessTableImpl?: () => ProcessTableEntry[]
  signalProcessImpl?: (pid: number, signal: DescendantSignal) => void
  /** SIGTERM 后等待后代退出的 grace；<=0 表示只发 SIGTERM。 */
  killGraceMs?: number
  /** 有界收敛轮数：期间 root 新起的后代也会被清理。 */
  maxRounds?: number
  sleepImpl?: (ms: number) => Promise<void>
}

/** 只用于中断后代进程的两个信号；不给 root 进程组发信号。 */
type DescendantSignal = 'TERM' | 'KILL'

const DEFAULT_KILL_GRACE_MS = 1_000
const KILL_POLL_INTERVAL_MS = 100
const DEFAULT_MAX_ROUNDS = 3

function signalProcess(pid: number, signal: DescendantSignal): void {
  execFileSync('/bin/kill', [`-${signal}`, String(pid)], { stdio: 'ignore' })
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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

function collectDescendants(processTable: ProcessTableEntry[], rootPid: number): Set<number> {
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
  return descendants
}

function signalProcesses(
  pids: readonly number[],
  signal: DescendantSignal,
  signalProcessImpl: (pid: number, signal: DescendantSignal) => void,
): void {
  for (const pid of pids) {
    try {
      signalProcessImpl(pid, signal)
    } catch (error) {
      const status = (error as NodeJS.ErrnoException & { status?: number }).status
      if (status !== 1) throw error
    }
  }
}

async function waitForSurvivors(
  pids: readonly number[],
  readProcessTableImpl: () => ProcessTableEntry[],
  killGraceMs: number,
  sleepImpl: (ms: number) => Promise<void>,
): Promise<number[]> {
  const polls = Math.max(1, Math.ceil(killGraceMs / KILL_POLL_INTERVAL_MS))
  for (let poll = 0; poll < polls; poll += 1) {
    await sleepImpl(KILL_POLL_INTERVAL_MS)
    const alive = new Set(readProcessTableImpl().map((entry) => entry.pid))
    if (pids.every((pid) => !alive.has(pid))) return []
  }
  const alive = new Set(readProcessTableImpl().map((entry) => entry.pid))
  return pids.filter((pid) => alive.has(pid))
}

/**
 * 中断 rootPid 的全部后代进程（不含 rootPid 自身）：先 SIGTERM，短 grace 后
 * 仍存活者再 SIGKILL；有界多轮复查，覆盖 root 在清理期间又起的新后代。
 *
 * 按 pid 逐个发信号，而不是按进程组：codex 的 app-server 与本会话 worker 处于
 * 同一进程组，按组发信号会连本会话 worker 和 app-server 一起杀掉。
 *
 * codex 调用方传 rootPid = codex.js wrapper（client.process.pid），并用
 * preserveDirectChildren 保留它的直接子进程（真正的 app-server），只清更深一层
 * 的工具/命令后代。
 *
 * 代价：app-server 的长生命周期子进程（例如将来的 MCP server）会被一并清掉；
 * 当前 codex 配置没有这类进程，且工具链路会自愈（窗口 B 中断后再跑工具仍成功）。
 *
 * rootParentPid 用于防御：root 崩溃后 pid 可能被复用，只有仍挂在预期父进程
 * 下的 root 才会被清理。
 */
export async function interruptDescendantProcesses(
  options: InterruptDescendantProcessesOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return
  const rootPid = options.rootPid ?? process.pid
  const readProcessTableImpl =
    options.processTable !== undefined
      ? () => options.processTable as ProcessTableEntry[]
      : (options.readProcessTableImpl ?? (() => readProcessTable(platform)))
  const signalProcessImpl = options.signalProcessImpl ?? signalProcess
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS
  const sleepImpl = options.sleepImpl ?? defaultSleep

  for (let round = 0; round < maxRounds; round += 1) {
    const processTable = readProcessTableImpl()
    const root = processTable.find((entry) => entry.pid === rootPid)
    if (!root) return
    if (options.rootParentPid !== undefined && root.parentPid !== options.rootParentPid) return
    const preserved = options.preserveDirectChildren
      ? new Set(
          processTable.filter((entry) => entry.parentPid === rootPid).map((entry) => entry.pid),
        )
      : undefined
    const pids = [...collectDescendants(processTable, rootPid)].filter(
      (pid) => pid !== rootPid && preserved?.has(pid) !== true,
    )
    if (pids.length === 0) return
    signalProcesses(pids, 'TERM', signalProcessImpl)
    if (killGraceMs <= 0) return
    const survivors = await waitForSurvivors(pids, readProcessTableImpl, killGraceMs, sleepImpl)
    if (survivors.length > 0) signalProcesses(survivors, 'KILL', signalProcessImpl)
  }
}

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
  const windowsArgs = platform === 'win32' ? ['hold-worker', '--', command, ...args] : args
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
 * 解析 Windows 桌面端 worker 容器：BEECODEAI_DESKTOP_BINARY → BEECODEAI_ENV 派生 Velopack current
 * （%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe）→ 旧同目录；
 * 都取不到明确报错，不静默起错 host（父提案 §4.5）。
 */
function resolveWindowsHost(
  command: string,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): string {
  const explicit = env.BEECODEAI_DESKTOP_BINARY?.trim()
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
    `无法解析 Windows 桌面端 worker 容器：已尝试 BEECODEAI_DESKTOP_BINARY、Velopack current、${legacy}`,
  )
}

export interface ProcessTableEntry {
  pid: number
  parentPid: number
  processGroupId: number
  /** ps command 列：用于区分长生命周期 helper（app-server）与本轮工具后代。 */
  command: string
}

interface InterruptDescendantProcessesOptions {
  platform?: NodeJS.Platform
  rootPid?: number
  /** root 必须仍挂在该 ppid 下；避免 root 崩溃后 pid 被复用而误杀无关进程。 */
  rootParentPid?: number
  /**
   * 命中者视为长生命周期 helper（例如 codex 原生 app-server），保留不杀；
   * 其余后代全部回收。未命中任何后代时不盲目保留，按工具后代清理并告警。
   */
  preserveDescendant?: (entry: ProcessTableEntry) => boolean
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
  // 用 process.kill 而不是 /bin/kill：后者对 ESRCH 和 EPERM 都返回 status 1，
  // 会把「没权限」静默吞掉；process.kill 能给出 errno。
  process.kill(pid, signal === 'TERM' ? 'SIGTERM' : 'SIGKILL')
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readProcessTable(platform: NodeJS.Platform): ProcessTableEntry[] {
  const executable = platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps'
  // -ww 防止 macOS ps 按终端宽度截断命令行，导致 app-server 匹配失败。
  const output = execFileSync(executable, ['-ww', '-axo', 'pid=,ppid=,pgid=,command='], {
    encoding: 'utf8',
  })
  const entries: ProcessTableEntry[] = []
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/)
    if (!match) continue
    const pid = Number(match[1])
    const parentPid = Number(match[2])
    const processGroupId = Number(match[3])
    if (![pid, parentPid, processGroupId].every((value) => Number.isSafeInteger(value))) continue
    entries.push({ pid, parentPid, processGroupId, command: match[4] ?? '' })
  }
  return entries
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
      const code = (error as NodeJS.ErrnoException).code
      // ESRCH 表示进程已经退出，是正常收敛；其它错误（尤其 EPERM）必须可见。
      if (code === 'ESRCH') continue
      console.warn(`[process-tree] failed to signal pid ${pid} with SIG${signal}:`, error)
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
 * 中断 rootPid 的后代进程（不含 rootPid 自身）：先 SIGTERM，短 grace 后仍存活
 * 者再 SIGKILL；有界多轮复查，覆盖 root 在清理期间又起的新后代。
 *
 * 按 pid 逐个发信号，而不是按进程组：codex 的 app-server 与本会话 worker 处于
 * 同一进程组，按组发信号会连本会话 worker 和 app-server 一起杀掉。
 *
 * codex 调用方传 rootPid = codex.js wrapper（client.process.pid），并用
 * preserveDescendant 保留命令行匹配原生 app-server 的后代；其余后代（工具、
 * shell、sleep）回收。这样既不依赖「app-server 一定是直接子进程」的树形状，
 * 也不会把整层直接子进程误当 helper 保留。
 *
 * 代价：app-server 自己的长生命周期子进程（MCP / code-mode host）也会被清掉；
 * 当前验收环境没有这类进程，工具链路会自愈，MCP 自愈未验证。若产品要支持
 * codex MCP，应改为按 turn 记 baseline，只杀本轮新增子树。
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
    const byPid = new Map(processTable.map((entry) => [entry.pid, entry]))
    const descendants = [...collectDescendants(processTable, rootPid)]
      .filter((pid) => pid !== rootPid)
      .map((pid) => byPid.get(pid))
      .filter((entry): entry is ProcessTableEntry => entry !== undefined)
    const preserved = new Set<number>()
    if (options.preserveDescendant) {
      const rootIsPreserved = options.preserveDescendant(root)
      for (const entry of descendants) {
        if (options.preserveDescendant(entry)) preserved.add(entry.pid)
      }
      if (!rootIsPreserved && preserved.size === 0 && descendants.length > 0 && round === 0) {
        // 树形状变化时不静默：全部按工具后代回收，窗口 B 的续跑断言会暴露。
        console.warn(
          `[process-tree] no descendant matched the preserved pattern; reclaiming ${descendants.length} descendant(s)`,
        )
      }
    }
    const pids = descendants.map((entry) => entry.pid).filter((pid) => !preserved.has(pid))
    if (pids.length === 0) return
    signalProcesses(pids, 'TERM', signalProcessImpl)
    if (killGraceMs <= 0) return
    const survivors = await waitForSurvivors(pids, readProcessTableImpl, killGraceMs, sleepImpl)
    if (survivors.length > 0) signalProcesses(survivors, 'KILL', signalProcessImpl)
  }
}

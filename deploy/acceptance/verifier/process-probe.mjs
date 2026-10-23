import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * 窗口 B（工具运行中中断）的进程探针。
 *
 * 断言「工具子进程真的启动过 / 真的被杀掉」，读本机 `ps`。只在 Verifier 与 Daemon 同机的
 * `run --local` 场景使用；Windows 控制机没有可用的 POSIX 进程表，直接抛错让上层不选中窗口 B。
 *
 * 与 daemon 的 `runtime/verification/process-probe.ts` 同算法（后代闭包 + 连续两次稳定快照），
 * 但顶层模块之间禁止 import，故在 deploy 内独立实现。
 */

const PROCESS_TABLE_UNAVAILABLE = 'Runtime process probe is unavailable on this control host'

/** 解析 `ps -axo pid=,ppid=,command=` 文本；command 可能含空格，只取前两列做数字。 */
export function parsePosixProcessTable(output) {
  return output
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/u))
    .filter((match) => match !== null)
    .map((match) => ({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      command: match[3],
    }))
    .filter(
      (entry) => Number.isSafeInteger(entry.pid) && Number.isSafeInteger(entry.parentPid),
    )
}

export function readProcessTable(
  platform = process.platform,
  run = execFileSync,
) {
  if (platform === 'win32') throw new Error(PROCESS_TABLE_UNAVAILABLE)
  const executable = platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps'
  return parsePosixProcessTable(
    run(executable, ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }),
  )
}

/** rootPid 及其全部后代的 pid 集合。 */
export function collectDescendants(rootPid, processes) {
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
  return descendants
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function createProcessProbe({
  rootPid,
  platform = process.platform,
  readProcesses = () => readProcessTable(platform),
  now = Date.now,
  wait = sleep,
}) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) {
    throw new Error('Runtime process probe requires a positive root pid')
  }
  // baseline 在构造时取得；调用方必须在「投放 prompt 之前」构造探针，
  // 这样只有本次 prompt 新起的工具后代才会被匹配到。
  const baseline = collectDescendants(rootPid, readProcesses())

  const newMatches = (match) => {
    const processes = readProcesses()
    const descendants = collectDescendants(rootPid, processes)
    return processes.filter(
      (entry) =>
        descendants.has(entry.pid) && !baseline.has(entry.pid) && match.test(entry.command),
    )
  }

  return {
    /** 等待「新增且命令行匹配」的后代稳定下来；返回稳定快照。 */
    async waitForNewDescendants({ match, timeoutMs = 90_000, intervalMs = 100 }) {
      const deadline = now() + timeoutMs
      let previous = ''
      while (now() < deadline) {
        const current = newMatches(match)
        const key = current
          .map((entry) => `${entry.pid}:${entry.command}`)
          .sort()
          .join(',')
        if (current.length > 0 && key === previous) return current
        previous = key
        await wait(intervalMs)
      }
      throw new Error('Timed out waiting for the Runtime tool process to start')
    },
    /** 等待给定 pid 全部消失；超时返回 false。 */
    async waitStopped(pids, timeoutMs) {
      const deadline = now() + timeoutMs
      while (pids.some(isProcessAlive) && now() < deadline) await wait(100)
      return pids.every((pid) => !isProcessAlive(pid))
    },
  }
}

/**
 * daemon 运行期状态发布文件（daemon.runtime.json）。
 *
 * Daemon 每次启动由 OS 分配监听端口后，把实际端口等运行期事实原子写进本部署
 * 数据根的该文件；CLI 运维命令未显式给 `--port` 时从这里取本部署的真实端口。
 * 它是本地端口唯一事实源，不承载任何 secret，也不进入 daemon-config.json。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DAEMON_RUNTIME_STATE_FILENAME = 'daemon.runtime.json'

export interface DaemonRuntimeState {
  /** Daemon 实际绑定的 TCP 端口。 */
  port: number
  /** 本次进程实例 ID；用于识别发布文件是否属于当前实例，避免串部署/过期。 */
  instanceId: string
  pid: number
  buildId: string
  startedAt: number
}

/** 本部署数据根下的运行期发布文件路径。 */
export function daemonRuntimeStatePath(dataDir: string): string {
  return join(dataDir, DAEMON_RUNTIME_STATE_FILENAME)
}

function parsePort(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : null
}

/** 宽松解析发布文件内容；字段不完整或类型非法一律返回 null（视为不可用）。 */
export function parseDaemonRuntimeState(raw: unknown): DaemonRuntimeState | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const port = parsePort(record.port)
  if (port === null) return null
  if (typeof record.instanceId !== 'string' || record.instanceId === '') return null
  if (typeof record.buildId !== 'string') return null
  const pid =
    typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0
      ? record.pid
      : 0
  const startedAt =
    typeof record.startedAt === 'number' && Number.isFinite(record.startedAt) ? record.startedAt : 0
  return { port, instanceId: record.instanceId, pid, buildId: record.buildId, startedAt }
}

/** 读取发布文件；文件缺失、损坏或字段非法时返回 null。 */
export function readDaemonRuntimeState(path: string): DaemonRuntimeState | null {
  try {
    return parseDaemonRuntimeState(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

/** 同目录临时文件 + rename 原子发布运行期状态（0644，不含 secret）。 */
export function writeDaemonRuntimeState(path: string, state: DaemonRuntimeState): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${randomUUID()}.runtime.tmp`)
  try {
    writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8', mode: 0o644 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * 优雅停机时清除发布文件：只在文件仍属于本实例（instanceId 相同）时删除，
 * 避免旧实例停机误删新实例刚写入的文件。best-effort，失败不抛出。
 */
export function clearDaemonRuntimeState(path: string, instanceId: string): void {
  try {
    const current = readDaemonRuntimeState(path)
    if (current?.instanceId === instanceId) rmSync(path, { force: true })
  } catch {
    // best-effort：停机清理失败不影响停机结果。
  }
}

/** 进程是否存活：`kill(pid, 0)` 成功即视为存活（无权限也说明进程存在）。 */
export function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 是否应该重写运行期发布文件（自愈判据）。纯函数，便于单测。
 *
 * 归属 = instanceId + 存活 pid：
 * - 文件缺失/损坏 → 重写；
 * - 同实例但 port/pid/buildId 任一不同（同实例端口错误）→ 重写；
 * - 不同实例且对方 pid 仍存活 → 让出，不抢另一个活实例的文件；
 * - 不同实例但对方 pid 已退出 → 视为残留，重写。
 */
export function shouldPublishDaemonRuntimeState(input: {
  current: DaemonRuntimeState | null
  own: DaemonRuntimeState
  isProcessAlive?: (pid: number) => boolean
}): boolean {
  const { current, own } = input
  if (current === null) return true
  if (current.instanceId === own.instanceId) {
    return (
      current.port !== own.port ||
      current.pid !== own.pid ||
      current.buildId !== own.buildId ||
      current.startedAt !== own.startedAt
    )
  }
  const isProcessAlive = input.isProcessAlive ?? defaultProcessAlive
  return current.pid <= 0 || !isProcessAlive(current.pid)
}

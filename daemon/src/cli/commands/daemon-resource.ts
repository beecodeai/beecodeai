/**
 * daemon resource 子命令 — daemon 资源状态查询
 *
 * beecodeai daemon resource [--json]
 *
 * 通过 POST /api/daemon/runtime/resource 查询全局资源概览 + per-session 资源详情。
 */

import type { Command } from 'commander'
import type { DaemonResourceOut } from '../../schemas/wire-outbound/daemon-resource'
import { formatBps, formatMemBytes, formatTable, truncate } from '../formatter'
import type { CliCommandServices } from '../runtime-services'

// ── 列定义 ──────────────────────────────────────────────────────────────────

export const SESSION_RESOURCE_COLUMNS = [
  { header: 'SESSION ID', key: 'sessionId' },
  { header: 'AGENT', key: 'agent' },
  { header: 'TASK', key: 'task' },
  { header: '隔离', key: 'isolation' },
  { header: 'CPU', key: 'cpu' },
  { header: '内存', key: 'memory' },
  { header: 'IO(R/W)', key: 'io' },
  { header: '进程', key: 'pids' },
  { header: '熔断', key: 'breaker' },
  { header: '活动', key: 'activity' },
]

export const HEAVY_WORKLOAD_COLUMNS = [
  { header: 'NAME', key: 'name' },
  { header: '存活', key: 'alive' },
  { header: '内存', key: 'memory' },
  { header: 'CPU', key: 'cpu' },
  { header: 'IO(R/W)', key: 'io' },
  { header: '进程', key: 'pids' },
]

// ── humanize ─────────────────────────────────────────────────────────────────

export function humanizeDaemonResource(
  data: DaemonResourceOut,
  write: (value: string) => void,
): void {
  // 全局概览
  write(`隔离模式: ${data.isolation}`)
  if (data.fallbackReason) {
    write(`降级原因: ${data.fallbackReason}`)
  }
  write(`PSI 健康: memory=${data.guard.psi.memory}, io=${data.guard.psi.io}`)
  if (data.disk.status === 'unavailable') {
    write(`磁盘: unavailable (${data.disk.error})`)
  } else {
    write(
      `磁盘: ${data.disk.status} ${data.disk.usedPercent}% · ${formatMemBytes(data.disk.availableBytes)} 可用 / ${formatMemBytes(data.disk.totalBytes)} 总量`,
    )
  }
  if (data.btrfs.health.status === 'not_btrfs') {
    write('BTRFS 元数据: not_btrfs')
  } else if (data.btrfs.health.status === 'unavailable') {
    write(`BTRFS 元数据: unavailable (${data.btrfs.health.error})`)
  } else {
    const runway = data.btrfs.health.metadataRunway
    write(
      `BTRFS 元数据: ${data.btrfs.health.status} ${runway.chunks.toFixed(1)} chunks (当前 ${runway.currentChunks.toFixed(1)} + 可扩 ${runway.expandableChunks})`,
    )
  }
  if (data.btrfs.subvolumes.status === 'unavailable') {
    write(`BTRFS 子卷: unavailable (${data.btrfs.subvolumes.error})`)
  } else {
    const subvolumes = data.btrfs.subvolumes
    write(
      `BTRFS 子卷: 总计 ${subvolumes.total}, Task 树 ${subvolumes.task}, 嵌套 ${subvolumes.nested}, 过期残留 ${subvolumes.expiredClosed}`,
    )
  }
  write(
    `限额: CPU=${data.guard.limits.cpuCores}核, 内存=${formatMemBytes(data.guard.limits.memoryHighBytes)}(high) / ${formatMemBytes(data.guard.limits.memoryMaxBytes)}(max)`,
  )
  write(`活跃 Session: ${data.activeSessionCount}`)

  // Session 资源表
  if (data.sessions.length > 0) {
    write('\nSession 资源:')
    const rows = data.sessions.map((s) => ({
      sessionId: truncate(String(s.sessionId), 16),
      agent: s.agentName ?? s.agentId,
      task: truncate(s.taskTitle ?? String(s.taskId), 16),
      isolation: s.isolation,
      cpu: `${s.cpu.cores.toFixed(1)}/${s.cpu.quotaCores.toFixed(1)}核`,
      memory: `${formatMemBytes(s.memory.currentBytes)}/${formatMemBytes(s.memory.maxBytes)}${s.memory.oomKilled ? ' OOM' : ''}`,
      io: `${formatBps(s.io.readBps)}/${formatBps(s.io.writeBps)}`,
      pids: `${s.pids.current}/${s.pids.max}`,
      breaker:
        s.breaker.state === 'interrupted' ? `⚠ ${s.breaker.dimension ?? '?'}` : s.breaker.state,
      activity:
        s.activity.status === null
          ? '未知'
          : `${s.activity.status} · 输出 ${s.activity.runtimeOutputAgeMs ?? '无'}ms`,
    }))
    formatTable(rows as Record<string, unknown>[], SESSION_RESOURCE_COLUMNS, write)
  } else {
    write('\nSession 资源: (无)')
  }

  // Heavy workloads
  if (data.heavyWorkloads.length > 0) {
    write('\nHeavy Workloads:')
    const rows = data.heavyWorkloads.map((w) => ({
      name: w.name,
      alive: w.alive ? '是' : '否',
      memory: `${formatMemBytes(w.memory.currentBytes)}/${formatMemBytes(w.memory.maxBytes)}`,
      cpu: `${w.cpu.cores.toFixed(1)}核`,
      io: `${formatBps(w.io.readBps)}/${formatBps(w.io.writeBps)}`,
      pids: `${w.pidsCurrent}/${w.pidsMax}`,
    }))
    formatTable(rows as Record<string, unknown>[], HEAVY_WORKLOAD_COLUMNS, write)
  }
}

// ── 命令注册 ─────────────────────────────────────────────────────────────────

export function registerDaemonResourceCommand(daemon: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling, write } = services
  daemon
    .command('resource')
    .description('查看 daemon 资源状态（CPU/内存/IO/PIDs/熔断）')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/resource', {})
        output(result, (data) => {
          humanizeDaemonResource(data as DaemonResourceOut, write)
        })
      }),
    )
}

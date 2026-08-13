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
import { daemonApiCall, output, withErrorHandling } from '../shared'

// ── 列定义 ──────────────────────────────────────────────────────────────────

export const SESSION_RESOURCE_COLUMNS = [
  { header: 'SESSION ID', key: 'session_id' },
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

export function humanizeDaemonResource(data: DaemonResourceOut): void {
  // 全局概览
  console.log(`隔离模式: ${data.isolation}`)
  if (data.fallback_reason) {
    console.log(`降级原因: ${data.fallback_reason}`)
  }
  console.log(`PSI 健康: memory=${data.guard.psi.memory}, io=${data.guard.psi.io}`)
  if (data.disk.status === 'unavailable') {
    console.log(`磁盘: unavailable (${data.disk.error})`)
  } else {
    console.log(
      `磁盘: ${data.disk.status} ${data.disk.used_percent}% · ${formatMemBytes(data.disk.available_bytes)} 可用 / ${formatMemBytes(data.disk.total_bytes)} 总量`,
    )
  }
  if (data.btrfs.health.status === 'not_btrfs') {
    console.log('BTRFS 元数据: not_btrfs')
  } else if (data.btrfs.health.status === 'unavailable') {
    console.log(`BTRFS 元数据: unavailable (${data.btrfs.health.error})`)
  } else {
    const runway = data.btrfs.health.metadata_runway
    console.log(
      `BTRFS 元数据: ${data.btrfs.health.status} ${runway.chunks.toFixed(1)} chunks (当前 ${runway.current_chunks.toFixed(1)} + 可扩 ${runway.expandable_chunks})`,
    )
  }
  if (data.btrfs.subvolumes.status === 'unavailable') {
    console.log(`BTRFS 子卷: unavailable (${data.btrfs.subvolumes.error})`)
  } else {
    const subvolumes = data.btrfs.subvolumes
    console.log(
      `BTRFS 子卷: 总计 ${subvolumes.total}, Task 树 ${subvolumes.task}, 嵌套 ${subvolumes.nested}, 过期残留 ${subvolumes.expired_closed}`,
    )
  }
  console.log(
    `限额: CPU=${data.guard.limits.cpu_cores}核, 内存=${formatMemBytes(data.guard.limits.memory_high_bytes)}(high) / ${formatMemBytes(data.guard.limits.memory_max_bytes)}(max)`,
  )
  console.log(`活跃 Session: ${data.active_session_count}`)

  // Session 资源表
  if (data.sessions.length > 0) {
    console.log('\nSession 资源:')
    const rows = data.sessions.map((s) => ({
      session_id: truncate(s.session_id, 16),
      agent: s.agent_display_name ?? s.agent_id,
      task: truncate(s.task_title ?? s.task_id, 16),
      isolation: s.isolation,
      cpu: `${s.cpu.cores.toFixed(1)}/${s.cpu.quota_cores.toFixed(1)}核`,
      memory: `${formatMemBytes(s.memory.current_bytes)}/${formatMemBytes(s.memory.max_bytes)}${s.memory.oom_killed ? ' OOM' : ''}`,
      io: `${formatBps(s.io.read_bps)}/${formatBps(s.io.write_bps)}`,
      pids: `${s.pids.current}/${s.pids.max}`,
      breaker:
        s.breaker.state === 'interrupted' ? `⚠ ${s.breaker.dimension ?? '?'}` : s.breaker.state,
      activity:
        s.activity.status === null
          ? '未知'
          : `${s.activity.status} · 输出 ${s.activity.runtime_output_age_ms ?? '无'}ms`,
    }))
    formatTable(rows as Record<string, unknown>[], SESSION_RESOURCE_COLUMNS)
  } else {
    console.log('\nSession 资源: (无)')
  }

  // Heavy workloads
  if (data.heavy_workloads.length > 0) {
    console.log('\nHeavy Workloads:')
    const rows = data.heavy_workloads.map((w) => ({
      name: w.name,
      alive: w.alive ? '是' : '否',
      memory: `${formatMemBytes(w.memory.current_bytes)}/${formatMemBytes(w.memory.max_bytes)}`,
      cpu: `${w.cpu.cores.toFixed(1)}核`,
      io: `${formatBps(w.io.read_bps)}/${formatBps(w.io.write_bps)}`,
      pids: `${w.pids_current}/${w.pids_max}`,
    }))
    formatTable(rows as Record<string, unknown>[], HEAVY_WORKLOAD_COLUMNS)
  }
}

// ── 命令注册 ─────────────────────────────────────────────────────────────────

export function registerDaemonResourceCommand(daemon: Command): void {
  daemon
    .command('resource')
    .description('查看 daemon 资源状态（CPU/内存/IO/PIDs/熔断）')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/resource', { include_btrfs: true })
        output(result, (data) => {
          humanizeDaemonResource(data as DaemonResourceOut)
        })
      }),
    )
}

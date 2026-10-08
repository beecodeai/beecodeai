/**
 * 重负载资源行 — 系统页 heavy workload 列表的单行
 *
 * 展示一个 heavy workload 的 CPU/内存/IO/进程 + 存活状态。
 * 与 session-resource-row 对齐风格，但不含熔断/关闭按钮。
 */

import type { DaemonResourceHeavy } from '@/lib/schemas/computer-capabilities'
import { cn } from '@/lib/utils'
import { barColor, formatBps, formatBytes, formatCores } from './resource-format'

function MetricBar({ label, pct, valueText }: { label: string; pct: number; valueText: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all', barColor(pct))}
          style={{ width: `${pct * 100}%` }}
        />
      </div>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{valueText}</span>
    </div>
  )
}

export function HeavyResourceRow({ workload }: { workload: DaemonResourceHeavy }) {
  const memPct =
    workload.memory.maxBytes > 0
      ? Math.min(1, workload.memory.currentBytes / workload.memory.maxBytes)
      : 0
  const throttlePct = Math.round(workload.cpu.throttleRatio * 100)
  const pidsHot = workload.pidsMax > 0 && workload.pidsCurrent / workload.pidsMax > 0.8

  return (
    <div className="px-4 py-3">
      {/* 标题行 + 状态 */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="overflow-x-auto text-[15px] font-medium text-foreground whitespace-nowrap">
            {workload.name}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            {workload.alive ? (
              <span className="text-xs text-emerald-600">运行中</span>
            ) : (
              <span className="text-xs text-muted-foreground">已停止</span>
            )}
            {workload.alive && throttlePct > 0 && (
              <span className="text-[10px] text-destructive">限流{throttlePct}%</span>
            )}
            {workload.alive && workload.memory.oomKilled && (
              <span className="text-[10px] text-destructive">OOM</span>
            )}
          </div>
        </div>
      </div>

      {/* 资源指标 */}
      {!workload.alive ? (
        <p className="mt-2 text-xs text-muted-foreground">进程已退出（残留目录）</p>
      ) : (
        <div className="mt-2 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="w-8 shrink-0 text-xs text-muted-foreground">CPU</span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatCores(workload.cpu.cores)} 核
            </span>
          </div>
          <MetricBar
            label="内存"
            pct={memPct}
            valueText={`${formatBytes(workload.memory.currentBytes)}/${workload.memory.maxBytes > 0 ? formatBytes(workload.memory.maxBytes) : '?'}`}
          />
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              IO 读 {formatBps(workload.io.readBps)} · 写 {formatBps(workload.io.writeBps)}
            </span>
            <span className={cn('tabular-nums', pidsHot && 'text-destructive')}>
              进程 {workload.pidsCurrent}/{workload.pidsMax > 0 ? workload.pidsMax : '?'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

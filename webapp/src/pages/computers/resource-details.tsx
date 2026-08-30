/**
 * 资源监控页 — 资源明细折叠区
 *
 * 面向排查的原始明细（隔离模式、磁盘路径与阈值、BTRFS、最近错误）。
 * 从电脑详情页移入：这些全是运行观察信息，只在本页出现。
 * 默认折叠：普通用户不需要，排查时可展开；数据不删除只收纳。
 */

import type { ComputerResource } from '@/lib/schemas/computers-api'
import type { ComputerHealthEntry } from '@/services/computer-store'
import { btrfsHealthSummary, formatBytes } from './resource-format'

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="break-all text-right font-mono">{value}</span>
    </div>
  )
}

export function ResourceDetails({
  entry,
}: {
  entry: ComputerHealthEntry | undefined
}) {
  const resource: ComputerResource | null = entry?.resource ?? null
  if (!resource) return null
  return (
    <details className="mx-4 mb-4 rounded-2xl bg-background px-4 py-3 shadow-sm">
      <summary className="cursor-pointer text-[15px] text-foreground/70">资源明细</summary>
      <div className="mt-3 space-y-2 text-xs">
        <DetailRow
          label="隔离模式"
          value={
            resource.fallbackReason
              ? `${resource.isolation}（${resource.fallbackReason}）`
              : resource.isolation
          }
        />
        <DetailRow
          label="磁盘路径"
          value={
            resource.disk.status === 'unavailable'
              ? `${resource.disk.path}（不可读取）`
              : `${resource.disk.path} · 已用 ${resource.disk.usedPercent}% · 预警 ${resource.disk.warningPercent}% · 停止 ${resource.disk.blockPercent}%`
          }
        />
        {resource.disk.status === 'unavailable' && (
          <DetailRow label="磁盘错误" value={resource.disk.error} />
        )}
        <DetailRow
          label="磁盘容量"
          value={
            resource.disk.status === 'unavailable'
              ? '—'
              : `${formatBytes(resource.disk.usedBytes)} / ${formatBytes(resource.disk.totalBytes)}`
          }
        />
        <DetailRow label="BTRFS 健康" value={btrfsHealthSummary(resource.btrfs.health)} />
        {resource.btrfs.health.status === 'unavailable' && (
          <DetailRow label="BTRFS 错误" value={resource.btrfs.health.error} />
        )}
        {entry?.error && <DetailRow label="最近错误" value={entry.error} />}
      </div>
    </details>
  )
}

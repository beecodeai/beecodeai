/**
 * 电脑详情 — 技术信息折叠区
 *
 * 面向排查的原始明细（ID、构建号、BTRFS、磁盘阈值、传感器、原始错误）。
 * 默认折叠：普通用户不需要，排查时可展开；数据不删除只收纳。
 */

import type { ComputerResource } from '@/lib/schemas/computers-api'
import type { ComputerHealthEntry } from '@/services/computer-store'
import { btrfsHealthSummary, btrfsSubvolumeSummary, formatBytes } from './resource-format'
import { ThermalSection } from './thermal-section'

function TechRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="break-all text-right font-mono">{value}</span>
    </div>
  )
}

export function TechInfo({
  computerId,
  daemonBuildText,
  entry,
}: {
  computerId: number
  daemonBuildText: string
  entry: ComputerHealthEntry | undefined
}) {
  const resource: ComputerResource | null = entry?.resource ?? null
  return (
    <details className="px-4 py-3">
      <summary className="cursor-pointer text-[15px] text-foreground/70">技术信息</summary>
      <div className="mt-3 space-y-2 text-xs">
        <TechRow label="电脑 ID" value={String(computerId)} />
        <TechRow label="Daemon 构建" value={daemonBuildText} />
        {resource && (
          <>
            <TechRow
              label="隔离模式"
              value={
                resource.fallbackReason
                  ? `${resource.isolation}（${resource.fallbackReason}）`
                  : resource.isolation
              }
            />
            <TechRow
              label="磁盘路径"
              value={
                resource.disk.status === 'unavailable'
                  ? `${resource.disk.path}（不可读取）`
                  : `${resource.disk.path} · 已用 ${resource.disk.usedPercent}% · 预警 ${resource.disk.warningPercent}% · 停止 ${resource.disk.blockPercent}%`
              }
            />
            {resource.disk.status === 'unavailable' && (
              <TechRow label="磁盘错误" value={resource.disk.error} />
            )}
            <TechRow
              label="磁盘容量"
              value={
                resource.disk.status === 'unavailable'
                  ? '—'
                  : `${formatBytes(resource.disk.usedBytes)} / ${formatBytes(resource.disk.totalBytes)}`
              }
            />
            <TechRow label="BTRFS 健康" value={btrfsHealthSummary(resource.btrfs.health)} />
            {resource.btrfs.health.status === 'unavailable' && (
              <TechRow label="BTRFS 错误" value={resource.btrfs.health.error} />
            )}
            <TechRow label="BTRFS 子卷" value={btrfsSubvolumeSummary(resource.btrfs.subvolumes)} />
            {resource.btrfs.subvolumes.status === 'unavailable' && (
              <TechRow label="BTRFS 子卷错误" value={resource.btrfs.subvolumes.error} />
            )}
          </>
        )}
        {entry?.error && <TechRow label="最近错误" value={entry.error} />}
      </div>
      {resource && resource.thermal.sensors.length > 0 && (
        <div className="mt-3">
          <ThermalSection sensors={resource.thermal.sensors} />
        </div>
      )}
    </details>
  )
}

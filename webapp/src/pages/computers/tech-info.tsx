/**
 * 电脑详情 — 技术信息折叠区
 *
 * 只承载电脑身份的原始标识（ID、构建号）。资源类明细
 * （隔离模式、磁盘路径、BTRFS 等）属于资源监控页的"资源明细"，
 * 不在本页出现。
 */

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
}: {
  computerId: number
  daemonBuildText: string
}) {
  return (
    <details className="px-4 py-3">
      <summary className="cursor-pointer text-[15px] text-foreground/70">技术信息</summary>
      <div className="mt-3 space-y-2 text-xs">
        <TechRow label="电脑 ID" value={String(computerId)} />
        <TechRow label="Daemon 构建" value={daemonBuildText} />
      </div>
    </details>
  )
}

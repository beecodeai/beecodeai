import { Loader2 } from 'lucide-react'
import type { FC } from 'react'
import { Button } from '@/components/ui'
import { useUsageStore } from '@/services/usage-store'
import { formatTime } from '@/utils/time-format'
import { formatDuration } from '../usage-format'

/**
 * 报告信息：ccusage 版本/升级 + 报告时间范围。
 * 放在滚动区首部，随内容一起滚动；更新时间使用静态绝对时间，不做每秒动态计时。
 */
export const UsageMeta: FC<{ computerId: number }> = ({ computerId }) => {
  const ccusageStatus = useUsageStore((state) => state.ccusageStatus)
  const ccusageLoading = useUsageStore((state) => state.ccusageLoading)
  const installCcusage = useUsageStore((state) => state.installCcusage)
  const report = useUsageStore((state) => state.report)
  const pendingDays = useUsageStore((state) => state.pendingDays)

  if (!(ccusageStatus?.available || pendingDays || report)) return null

  const ccusageVersion = ccusageStatus?.version?.replace(/^ccusage\s+v?/i, '')

  return (
    <div className="pt-1 text-xs text-muted-foreground">
      {ccusageStatus?.available && (
        <div className="flex min-h-8 items-center justify-between gap-3">
          <span className={ccusageStatus.error ? 'text-destructive' : undefined}>
            {ccusageStatus.error
              ? `升级失败：${ccusageStatus.error}`
              : `ccusage ${ccusageVersion ? `v${ccusageVersion}` : ''}`}
          </span>
          {ccusageStatus.installable && (
            <Button
              size="sm"
              variant="ghost"
              disabled={ccusageStatus.installing || ccusageLoading}
              onClick={() => void installCcusage(computerId)}
            >
              {ccusageStatus.installing ? (
                <Loader2 size={14} className="animate-spin" />
              ) : ccusageStatus.error ? (
                '重试'
              ) : (
                '升级'
              )}
            </Button>
          )}
        </div>
      )}
      {pendingDays ? (
        <p className="min-h-7 leading-7 text-primary">正在生成 {pendingDays} 天报告…</p>
      ) : report ? (
        <p className="min-h-7 whitespace-nowrap leading-7">
          {report.since} 至 {report.until} · 用时 {formatDuration(report.durationMs)} ·{' '}
          {formatTime(report.generatedAt)} 更新
        </p>
      ) : null}
    </div>
  )
}

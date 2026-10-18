import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { localBinaryLocationLabel, saveLocalText } from '@/plugins/file-download'
import { type DiagnosticSummary, exportText, getSummary } from '@/services/diagnostic-log'
import { isCapacitor } from '@/utils/platform'

const WEB_NOTE = '仅保留本次运行日志，退出应用前请先导出。'
const DEVICE_NOTE = '日志只保存在本机；点「导出日志」生成文件，可作为附件发给开发者排查问题。'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function parseDate(iso: string | null): Date | null {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

function datePart(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function timePart(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 首次导出文件名携带导出时刻，避免多次导出互相覆盖。 */
export function diagnosticExportFilename(now: Date = new Date()): string {
  return `beecodeai-diagnostics-${now.toISOString().replace(/[:.]/g, '-')}.txt`
}

export function formatDiagnosticBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 时间范围：同日显示 "MM-DD HH:mm ~ HH:mm"，跨天两端都带日期。
 * 任一为空时只显示存在的一端，都为空显示 "—"。
 */
export function formatDiagnosticRange(oldest: string | null, newest: string | null): string {
  const start = parseDate(oldest)
  const end = parseDate(newest)
  if (!start && !end) return '—'
  if (start && !end) return `${datePart(start)} ${timePart(start)}`
  if (!start && end) return `${datePart(end)} ${timePart(end)}`
  if (start && end) {
    const sameDay =
      start.getFullYear() === end.getFullYear() &&
      start.getMonth() === end.getMonth() &&
      start.getDate() === end.getDate()
    const endText = sameDay ? timePart(end) : `${datePart(end)} ${timePart(end)}`
    return `${datePart(start!)} ${timePart(start!)} ~ ${endText}`
  }
  return '—'
}

interface InfoRowProps {
  label: string
  value: string
  note?: string
}

function InfoRow({ label, value, note }: InfoRowProps) {
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-4 px-4 py-4">
      <span className="text-[17px] text-foreground">{label}</span>
      <div className="min-w-0 text-right">
        <span className="break-all font-mono text-sm leading-6 text-foreground">{value}</span>
        {note && <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>}
      </div>
    </li>
  )
}

export function DiagnosticLogPage() {
  const native = isCapacitor()
  const [summary, setSummary] = useState<DiagnosticSummary | null>(null)
  const [exporting, setExporting] = useState(false)

  // 进入页面时读取一次汇总；导出后刷新大小。
  const refresh = useCallback(async () => {
    try {
      setSummary(await getSummary())
    } catch (error) {
      console.error('[DiagnosticLogPage] load summary failed:', error)
      setSummary(null)
    }
  }, [])

  // 首次挂载读取汇总（React StrictMode 下会执行两次，幂等）。
  useEffect(() => {
    void refresh()
  }, [refresh])

  const count = summary?.count ?? 0
  const countText = summary ? `${summary.count} 条` : '—'
  const rangeText = formatDiagnosticRange(summary?.oldest ?? null, summary?.newest ?? null)
  const sizeText = summary
    ? native
      ? `${formatDiagnosticBytes(summary.bytes)} / 10 MB`
      : `${formatDiagnosticBytes(summary.bytes)} / 2 MB`
    : '—'

  const handleExport = async () => {
    if (!summary || summary.count === 0 || exporting) return
    setExporting(true)
    try {
      const text = await exportText()
      const savedName = await saveLocalText(text, diagnosticExportFilename())
      // 用户在保存对话框取消：不弹成功，也不当失败。
      if (savedName === null) return
      toast.success('已导出诊断日志', {
        description: `${savedName} · 已保存到${localBinaryLocationLabel()}`,
      })
      await refresh()
    } catch (error) {
      toast.error('导出失败', {
        description: errorText(error),
      })
    } finally {
      setExporting(false)
    }
  }

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="诊断日志" backButton />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: `calc(1rem + var(--safe-area-bottom))` }}
      >
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <InfoRow label="日志条数" value={countText} />
          <InfoRow label="时间范围" value={rangeText} />
          <InfoRow
            label="占用大小"
            value={sizeText}
            note={native ? undefined : '仅本次运行，上限 2 MB'}
          />
        </ul>
        <p className="px-1 text-xs text-muted-foreground">{native ? DEVICE_NOTE : WEB_NOTE}</p>
      </div>
      <div
        className="shrink-0 border-t border-border bg-background px-4 py-3"
        style={{ paddingBottom: `calc(0.75rem + var(--safe-area-bottom))` }}
      >
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          disabled={!summary || count === 0 || exporting}
          onClick={() => void handleExport()}
        >
          {exporting ? '正在导出…' : '导出日志'}
        </Button>
      </div>
    </PageLayout>
  )
}

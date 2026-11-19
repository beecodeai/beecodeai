import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { localBinaryLocationLabel, saveLocalText } from '@/plugins/file-download'
import {
  appendHostSection,
  buildDiagnosticExcerpt,
  type DiagnosticExcerpt,
  type DiagnosticHostInput,
  type DiagnosticSummary,
  exportText,
  getSummary,
} from '@/services/diagnostic-log'
import { hasLocalRuntime, localRuntime } from '@/services/local-runtime'
import { isCapacitor } from '@/utils/platform'

const WEB_NOTE = '仅保留本次运行日志，退出应用前请先导出。'
const DEVICE_NOTE =
  '日志只保存在本机；点「导出日志」生成一个文件（含客户端与主机日志），可作为附件发给开发者排查问题。'
const PREVIEW_NOTE = '预览为 64 KB 节选，完整内容请用「导出日志」'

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

interface HostState {
  status: 'loading' | 'ok' | 'missing' | 'error'
  bytes: number
  truncated: boolean
  reason: string | null
}

export function DiagnosticLogPage() {
  const native = isCapacitor()
  const [summary, setSummary] = useState<DiagnosticSummary | null>(null)
  const [exporting, setExporting] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [preview, setPreview] = useState<DiagnosticExcerpt | null>(null)
  const [host, setHost] = useState<HostState>({
    status: 'loading',
    bytes: 0,
    truncated: false,
    reason: null,
  })
  const { copy, copied } = useClipboard()
  const copiedBytesRef = useRef<number | null>(null)

  // 进入页面时读取一次汇总；导出后刷新大小。
  const refresh = useCallback(async () => {
    try {
      setSummary(await getSummary())
    } catch (error) {
      console.error('[DiagnosticLogPage] load summary failed:', error)
      setSummary(null)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!copied || copiedBytesRef.current === null) return
    toast.success(`已复制 ${formatDiagnosticBytes(copiedBytesRef.current)}`)
    copiedBytesRef.current = null
  }, [copied])

  const readHost = useCallback(async (): Promise<DiagnosticHostInput> => {
    // web / 桌面没有主机日志：整段不出现，不要凭空写「主机日志读不到」。
    if (!hasLocalRuntime()) return { status: 'unsupported' }
    try {
      const result = await localRuntime.readLog()
      if (!result.text || result.text === '暂无日志') {
        return { status: 'missing', reason: '运行时日志尚未生成' }
      }
      return { status: 'included', text: result.text, truncated: result.truncated }
    } catch (error) {
      return { status: 'missing', reason: errorText(error) }
    }
  }, [])

  // 主机段是导出/预览的一部分：进页面先探一次，作为「主机日志」行的展示依据。
  useEffect(() => {
    let cancelled = false
    if (!hasLocalRuntime()) {
      setHost({ status: 'missing', bytes: 0, truncated: false, reason: null })
      return
    }
    void localRuntime
      .readLog()
      .then((result) => {
        if (cancelled) return
        if (!result.text || result.text === '暂无日志') {
          setHost({ status: 'missing', bytes: 0, truncated: false, reason: null })
          return
        }
        setHost({
          status: 'ok',
          bytes: new TextEncoder().encode(result.text).length,
          truncated: result.truncated,
          reason: null,
        })
      })
      .catch((error) => {
        if (!cancelled) {
          setHost({ status: 'error', bytes: 0, truncated: false, reason: errorText(error) })
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  const count = summary?.count ?? 0
  const countText = summary ? `${summary.count} 条` : '—'
  const rangeText = formatDiagnosticRange(summary?.oldest ?? null, summary?.newest ?? null)
  const sizeText = summary
    ? native
      ? `${formatDiagnosticBytes(summary.bytes)} / 10 MB`
      : `${formatDiagnosticBytes(summary.bytes)} / 2 MB`
    : '—'

  const hostValue = (() => {
    if (!hasLocalRuntime()) return '不适用'
    if (host.status === 'loading') return '读取中…'
    if (host.status === 'ok') {
      return `已包含 · ${formatDiagnosticBytes(host.bytes)}${host.truncated ? '（已截断）' : ''}`
    }
    if (host.status === 'error') return `读不到（${host.reason ?? '未知原因'}）`
    return '未生成'
  })()

  // 客户端 0 条但主机段存在时，导出/预览仍可用（否则主机日志导不出去）。
  const canExport = summary !== null && (count > 0 || host.status === 'ok')

  const openPreview = async () => {
    if (!canExport || preparing) return
    setPreparing(true)
    try {
      const client = await exportText()
      setPreview(buildDiagnosticExcerpt({ client, host: await readHost() }))
    } catch (error) {
      toast.error('预览失败', { description: errorText(error) })
    } finally {
      setPreparing(false)
    }
  }

  const handleCopy = async () => {
    if (!preview) return
    copiedBytesRef.current = preview.bytes
    await copy(preview.text)
  }

  const handleExport = async () => {
    if (!canExport || exporting) return
    setExporting(true)
    try {
      const client = await exportText()
      const text = appendHostSection(client, await readHost())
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
          {hasLocalRuntime() && <InfoRow label="主机日志" value={hostValue} />}
        </ul>
        <p className="px-1 text-xs text-muted-foreground">{native ? DEVICE_NOTE : WEB_NOTE}</p>
      </div>
      <div
        className="shrink-0 border-t border-border bg-background px-4 py-3"
        style={{ paddingBottom: `calc(0.75rem + var(--safe-area-bottom))` }}
      >
        <div className="flex gap-3">
          <Button
            variant="outline"
            size="lg"
            className="flex-1"
            disabled={!canExport || preparing}
            onClick={() => void openPreview()}
          >
            {preparing ? <Loader2 className="size-4 animate-spin" /> : '预览'}
          </Button>
          <Button
            variant="primary"
            size="lg"
            className="flex-1"
            disabled={!canExport || exporting}
            onClick={() => void handleExport()}
          >
            {exporting ? '正在导出…' : '导出日志'}
          </Button>
        </div>
      </div>
      <Drawer
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) setPreview(null)
        }}
      >
        <DrawerContent className="max-h-[85vh]">
          <DrawerHeader className="text-left">
            <DrawerTitle>预览</DrawerTitle>
            <DrawerDescription>
              {PREVIEW_NOTE}
              {preview ? ` · ${formatDiagnosticBytes(preview.bytes)}` : ''}
            </DrawerDescription>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
            <pre className="whitespace-pre rounded-lg bg-muted p-3 font-mono text-xs leading-5 text-foreground">
              {preview?.text ?? ''}
            </pre>
          </div>
          <DrawerFooter>
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              onClick={() => void handleCopy()}
            >
              复制全文
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}

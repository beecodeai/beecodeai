import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { localBinaryLocationLabel, saveLocalText } from '@/plugins/file-download'
import {
  exportDesktopLogArchive,
  hasDesktopLocalLogs,
  readDesktopLogPreview,
  readDesktopLogs,
} from '@/services/desktop-diagnostic-log'
import {
  buildClientSegment,
  buildExcerpt,
  type DiagnosticExcerpt,
  type DiagnosticSegment,
  type DiagnosticSummary,
  getSummary,
} from '@/services/diagnostic-log'
import {
  hasLocalRuntime,
  type LocalLogPreviewSegment,
  type LocalLogSegment,
  localRuntime,
} from '@/services/local-runtime'
import { formatBytes } from '@/utils/format-bytes'
import { DiagnosticLogView } from './diagnostic-log-view'

const WEB_NOTE = '日志只在本次运行期间保留，导出后可发给开发者排查问题。'
const DESKTOP_NOTE = '客户端日志只在本次运行期间保留；导出会带上这台电脑上的运行日志。'
const DEVICE_NOTE = '日志只保存在本机，导出后可发给开发者排查问题。'

/** 取最早 / 最晚的时间；解析不了的值跳过。 */
function earliest(values: Array<string | null>): string | null {
  let best: string | null = null
  for (const value of values) {
    const date = parseDate(value)
    if (!date) continue
    if (!best || date < new Date(best)) best = value
  }
  return best
}

function latest(values: Array<string | null>): string | null {
  let best: string | null = null
  for (const value of values) {
    const date = parseDate(value)
    if (!date) continue
    if (!best || date > new Date(best)) best = value
  }
  return best
}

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

function toSegment(segment: LocalLogPreviewSegment): DiagnosticSegment {
  return {
    key: segment.key,
    title: segment.title,
    bytes: segment.bytes,
    shownBytes: segment.shownBytes,
    truncated: segment.truncated,
    missing: segment.missing,
    omitted: segment.omitted,
    error: segment.error,
    text: segment.text,
  }
}

/** 预览拿不到时也保留段头：把读取失败写进该段，不把整页变成错误页。 */
function failedSegments(segments: LocalLogSegment[], reason: string): DiagnosticSegment[] {
  return segments.map((segment) => ({
    key: segment.key,
    title: segment.title,
    bytes: segment.bytes,
    shownBytes: 0,
    truncated: segment.truncated,
    missing: segment.missing,
    omitted: false,
    error: reason,
    text: '',
  }))
}

/** 预览末尾补「未包含」：没装 / 容器不存在这类来源，只有桌面会有。 */
function withNotes(excerpt: DiagnosticExcerpt, notes: string[]): DiagnosticExcerpt {
  if (notes.length === 0) return excerpt
  const block = ['===== 未包含 =====', ...notes.map((note) => '- ' + note)].join('\n')
  const text = excerpt.text + '\n\n' + block
  return { text, bytes: new TextEncoder().encode(text).length }
}

export function DiagnosticLogPage() {
  const host = hasLocalRuntime()
  const desktop = hasDesktopLocalLogs()
  const [summary, setSummary] = useState<DiagnosticSummary | null>(null)
  const [serverSegments, setServerSegments] = useState<LocalLogSegment[]>([])
  const [exporting, setExporting] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [preview, setPreview] = useState<DiagnosticExcerpt | null>(null)
  const { copy, copied } = useClipboard()
  const copiedBytesRef = useRef<number | null>(null)

  // 进页面读一次汇总；失败按 0 处理，页面不升级成错误态。
  const refresh = useCallback(async () => {
    try {
      setSummary(await getSummary())
    } catch (error) {
      console.error('[DiagnosticLogPage] load summary failed:', error)
      setSummary(null)
    }
  }, [])

  const readServerSegments = useCallback(async (): Promise<LocalLogSegment[]> => {
    try {
      if (desktop) {
        const result = await readDesktopLogs()
        return result.segments
      }
      if (!host) return []
      const result = await localRuntime.readLogs()
      return result.segments
    } catch (error) {
      console.error('[DiagnosticLogPage] read local logs failed:', error)
      return []
    }
  }, [desktop, host])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    let cancelled = false
    void readServerSegments().then((segments) => {
      if (!cancelled) setServerSegments(segments)
    })
    return () => {
      cancelled = true
    }
  }, [readServerSegments])

  useEffect(() => {
    if (!copied || copiedBytesRef.current === null) return
    toast.success(`已复制 ${formatBytes(copiedBytesRef.current)}`)
    copiedBytesRef.current = null
  }, [copied])

  const serverBytes = serverSegments.reduce(
    (total, segment) => total + (segment.missing || segment.error ? 0 : segment.bytes),
    0,
  )
  // 占用大小 = 客户端 + 本机全部日志；不展示容量上限，也不单独拆本机那一块。
  const totalBytes = (summary?.bytes ?? 0) + serverBytes
  // 时间范围同样覆盖全部段：客户端来自 summary，本机各段取各自首尾行。
  const rangeText = formatDiagnosticRange(
    earliest([summary?.oldest ?? null, ...serverSegments.map((item) => item.oldest ?? null)]),
    latest([summary?.newest ?? null, ...serverSegments.map((item) => item.newest ?? null)]),
  )
  const sizeText = formatBytes(totalBytes)

  const readHostPreview = useCallback(async (): Promise<{
    segments: DiagnosticSegment[]
    notes: string[]
  }> => {
    // 桌面：命令整体失败要 toast，不打开一份只有客户端的预览；Android 仍按单段失败降级。
    if (desktop) {
      const result = await readDesktopLogPreview()
      return { segments: result.segments.map(toSegment), notes: result.notes }
    }
    if (!host) return { segments: [], notes: [] }
    try {
      const result = await localRuntime.readLogPreview()
      return { segments: result.segments.map(toSegment), notes: [] }
    } catch (error) {
      return { segments: failedSegments(serverSegments, errorText(error)), notes: [] }
    }
  }, [desktop, host, serverSegments])

  const openPreview = async () => {
    if (preparing) return
    setPreparing(true)
    try {
      const client = await buildClientSegment()
      // 内存里的客户端日志为空：预览里不摆导出头，直接显示「（空）」；导出仍用带头的正文。
      const previewClient = client.bytes === 0 && !client.missing ? { ...client, text: '' } : client
      const hostPreview = await readHostPreview()
      const excerpt = buildExcerpt([previewClient, ...hostPreview.segments])
      setPreview(withNotes(excerpt, hostPreview.notes))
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
    if (exporting) return
    setExporting(true)
    try {
      const client = await buildClientSegment()
      if (desktop) {
        const saved = await exportDesktopLogArchive({
          clientText: client.text,
          filename: diagnosticExportFilename(),
        })
        // 用户在保存对话框取消：不弹成功，也不当失败。
        if (saved === null) return
        toast.success('已导出诊断日志', {
          description: `${saved.filename} · 已保存到${localBinaryLocationLabel()}`,
        })
      } else if (host) {
        const saved = await localRuntime.exportLogArchive({
          clientText: client.text,
          clientBytes: client.bytes,
          clientShownBytes: client.shownBytes,
          clientTruncated: client.truncated,
          clientError: client.error,
        })
        toast.success('已导出诊断日志', {
          description: `${saved.filename} · 已保存到${localBinaryLocationLabel()}`,
        })
      } else {
        // Web / 标准版：只有客户端日志，打成 zip 没有意义，直接给一个 txt。
        const savedName = await saveLocalText(client.text, diagnosticExportFilename())
        if (savedName === null) return
        toast.success('已导出诊断日志', {
          description: `${savedName} · 已保存到${localBinaryLocationLabel()}`,
        })
      }
      await refresh()
      setServerSegments(await readServerSegments())
    } catch (error) {
      toast.error('导出失败', { description: errorText(error) })
    } finally {
      setExporting(false)
    }
  }

  return (
    <DiagnosticLogView
      rangeText={rangeText}
      sizeText={sizeText}
      note={host ? DEVICE_NOTE : desktop ? DESKTOP_NOTE : WEB_NOTE}
      preparing={preparing}
      exporting={exporting}
      preview={preview}
      onPreview={() => void openPreview()}
      onExport={() => void handleExport()}
      onCopy={() => void handleCopy()}
      onPreviewOpenChange={(open) => {
        if (!open) setPreview(null)
      }}
    />
  )
}

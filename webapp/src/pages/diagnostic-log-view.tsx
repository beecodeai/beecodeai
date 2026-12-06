import { Loader2 } from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type { DiagnosticExcerpt } from '@/services/diagnostic-log'

const PREVIEW_NOTE = '预览为日志节选，完整内容请用「导出日志」'

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-4 px-4 py-4">
      <span className="text-[17px] text-foreground">{label}</span>
      <div className="min-w-0 text-right">
        <span className="break-all font-mono text-sm leading-6 text-foreground">{value}</span>
      </div>
    </li>
  )
}

export interface DiagnosticLogViewProps {
  /** 时间范围文案；没有日志时为「—」。 */
  rangeText: string
  /** 占用大小文案；没有日志时为「0 B」。 */
  sizeText: string
  /** 底部说明：Web 与原生 / 桌面不同。 */
  note: string
  preparing: boolean
  exporting: boolean
  preview: DiagnosticExcerpt | null
  onPreview: () => void
  onExport: () => void
  onCopy: () => void
  onPreviewOpenChange: (open: boolean) => void
}

/**
 * 诊断日志页的界面部分：只有「时间范围 / 占用大小」两行、说明和两个动作。
 *
 * 没有日志、读不到某一段都不是独立页面状态：导出始终可用，读不到的原因写进导出文件。
 * 页面不显示读取错误：证据在导出文件里；失败出口是命令整体失败 / 整包写盘失败。
 */
export function DiagnosticLogView({
  rangeText,
  sizeText,
  note,
  preparing,
  exporting,
  preview,
  onPreview,
  onExport,
  onCopy,
  onPreviewOpenChange,
}: DiagnosticLogViewProps) {
  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="诊断日志" backButton />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <InfoRow label="时间范围" value={rangeText} />
          <InfoRow label="占用大小" value={sizeText} />
        </ul>
        <p className="px-1 text-xs text-muted-foreground">{note}</p>
      </div>
      <div
        className="shrink-0 border-t border-border bg-background px-4 py-3"
        style={{ paddingBottom: 'calc(0.75rem + var(--safe-area-bottom))' }}
      >
        <div className="flex gap-3">
          <Button
            variant="outline"
            size="lg"
            className="flex-1"
            disabled={preparing || exporting}
            onClick={onPreview}
          >
            {preparing ? <Loader2 className="size-4 animate-spin" /> : '预览'}
          </Button>
          <Button
            variant="primary"
            size="lg"
            className="flex-1"
            disabled={preparing || exporting}
            onClick={onExport}
          >
            {exporting ? '正在导出…' : '导出日志'}
          </Button>
        </div>
      </div>
      <Modal
        open={preview !== null}
        onOpenChange={onPreviewOpenChange}
        variant="content"
        title="预览"
        description={PREVIEW_NOTE}
        bodyClassName="px-6 py-3"
        footer={
          <Button variant="primary" onClick={onCopy}>
            复制全文
          </Button>
        }
      >
        <pre className="overflow-x-auto whitespace-pre rounded-lg bg-muted p-3 font-mono text-xs leading-5 text-foreground">
          {preview?.text ?? ''}
        </pre>
      </Modal>
    </PageLayout>
  )
}

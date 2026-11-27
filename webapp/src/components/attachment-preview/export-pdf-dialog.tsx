import {
  Check,
  ExternalLink,
  FileText,
  Loader2,
  Printer,
  RotateCcw,
  Share2,
  TriangleAlert,
  X,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'

/** 导出 PDF 对话框三态。 */
export type ExportPdfState =
  | { status: 'exporting'; filename: string }
  | {
      status: 'done'
      filename: string
      sizeBytes: number
      pages?: number
      location: string
      truncated: boolean
      uri?: string
      failedImages: number
      webPrinted: boolean
    }
  | { status: 'error'; message: string; detail?: string }

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface ExportPdfDialogProps {
  state: ExportPdfState | null
  onClose: () => void
  onOpen: (uri: string) => void
  onShare: (uri: string) => void
  onRetry: () => void
}

// 三态顶部状态标识规格一致：56px 圆底 + 28px 图标。
function StatusBadge({
  tone,
  children,
}: {
  tone: 'loading' | 'success' | 'error' | 'neutral'
  children: React.ReactNode
}) {
  const toneClass = {
    loading: 'bg-primary/10',
    success: 'bg-emerald-500/10',
    error: 'bg-amber-500/10',
    neutral: 'bg-muted',
  }[tone]
  return (
    <div className={`flex size-14 items-center justify-center rounded-full ${toneClass}`}>
      {children}
    </div>
  )
}

export function ExportPdfDialog({
  state,
  onClose,
  onOpen,
  onShare,
  onRetry,
}: ExportPdfDialogProps) {
  const exporting = state?.status === 'exporting'
  const title =
    state?.status === 'exporting'
      ? '正在生成 PDF…'
      : state?.status === 'error'
        ? '导出失败'
        : state?.status === 'done'
          ? state.webPrinted
            ? '已打开打印对话框'
            : '导出完成'
          : ''

  return (
    <Modal
      open={state !== null}
      onOpenChange={(next) => {
        if (!next && !exporting) onClose()
      }}
      variant="confirm"
      busy={exporting}
      className="max-w-md"
      title={title}
      footer={
        state?.status === 'done' ? (
          <>
            {state.uri && (
              <>
                <Button size="lg" onClick={() => onShare(state.uri as string)}>
                  <Share2 className="size-5" strokeWidth={2} />
                  分享
                </Button>
                <Button variant="outline" size="lg" onClick={() => onOpen(state.uri as string)}>
                  <ExternalLink className="size-5" strokeWidth={2} />
                  打开
                </Button>
              </>
            )}
            <Button variant="outline" size="lg" onClick={onClose}>
              <X className="size-5" strokeWidth={2} />
              关闭
            </Button>
          </>
        ) : state?.status === 'error' ? (
          <>
            <Button size="lg" onClick={onRetry}>
              <RotateCcw className="size-5" strokeWidth={2} />
              重试
            </Button>
            <Button variant="outline" size="lg" onClick={onClose}>
              <X className="size-5" strokeWidth={2} />
              关闭
            </Button>
          </>
        ) : undefined
      }
    >
      {state?.status === 'exporting' && (
        <div className="flex flex-col items-center gap-5 py-2">
          <StatusBadge tone="loading">
            <Loader2 className="size-7 animate-spin text-primary" />
          </StatusBadge>
          <div className="space-y-2 text-center">
            <p className="line-clamp-2 break-all text-sm text-muted-foreground">{state.filename}</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              文档较大时可能需要一些时间，请保持在 App 内；导出中无法关闭。
            </p>
          </div>
        </div>
      )}

      {state?.status === 'done' && (
        <>
          <div className="flex flex-col items-center gap-5">
            {/* Web 打印分支并未保存成功，用中性「打印」标识，避免绿勾误导。 */}
            {state.webPrinted ? (
              <StatusBadge tone="neutral">
                <Printer className="size-7 text-muted-foreground" strokeWidth={2} />
              </StatusBadge>
            ) : (
              <StatusBadge tone="success">
                <Check className="size-7 text-emerald-600" strokeWidth={2.5} />
              </StatusBadge>
            )}
            {state.webPrinted && (
              <p className="text-sm text-muted-foreground">请选择“另存为 PDF”保存</p>
            )}
          </div>

          {!state.webPrinted && (
            <div className="mt-4 flex items-center gap-4 rounded-xl bg-muted/40 p-4">
              <FileText className="size-5 shrink-0 text-primary" />
              <div className="min-w-0 space-y-2">
                <p className="break-all text-sm font-medium leading-5 text-foreground">
                  {state.filename}
                </p>
                {/* 对话框里横向滚动会藏信息；位置必要时应换行显示完整（负责人明确此场景允许 2 行）。 */}
                <p className="break-words text-xs text-muted-foreground">
                  {formatBytes(state.sizeBytes)}
                  {state.pages ? ` · ${state.pages} 页` : ''} · 已保存到{state.location}
                </p>
                {state.truncated && (
                  <p className="text-xs text-muted-foreground">
                    文档较长，已导出约 {state.pages} 页内容
                  </p>
                )}
                {state.failedImages > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {state.failedImages} 张图片未能加载，已用占位
                  </p>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {state?.status === 'error' && (
        <>
          <div className="flex flex-col items-center gap-5">
            <StatusBadge tone="error">
              <TriangleAlert className="size-7 text-amber-600" strokeWidth={2} />
            </StatusBadge>
            <p className="text-center text-sm leading-6 text-muted-foreground">{state.message}</p>
          </div>
          {state.detail && state.detail !== state.message && (
            <details className="mt-4 rounded-lg bg-muted/40 p-3">
              <summary className="cursor-pointer text-xs text-muted-foreground">
                查看错误详情
              </summary>
              <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all text-left text-xs text-muted-foreground">
                {state.detail}
              </pre>
            </details>
          )}
        </>
      )}
    </Modal>
  )
}

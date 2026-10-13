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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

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

// 按钮统一：44px 高、全宽（移动端）、图标与文字 8px 间距。
const ACTION_BUTTON = 'h-11 w-full gap-2 text-base sm:w-auto'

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
  return (
    <Dialog
      open={state !== null}
      onOpenChange={(next) => {
        if (!next && !exporting) onClose()
      }}
    >
      <DialogContent
        data-testid="export-pdf-dialog"
        aria-describedby={undefined}
        className="gap-6 sm:max-w-md"
        onInteractOutside={(event) => {
          // 生成中不可关闭：底层插件调用无法取消，允许关闭会误导。
          if (exporting) event.preventDefault()
        }}
      >
        {state?.status === 'exporting' && (
          <div className="flex flex-col items-center gap-5 px-2 py-4">
            <StatusBadge tone="loading">
              <Loader2 className="size-7 animate-spin text-primary" />
            </StatusBadge>
            <div className="space-y-2 text-center">
              <DialogTitle className="text-lg">正在生成 PDF…</DialogTitle>
              <DialogDescription className="line-clamp-2 break-all">
                {state.filename}
              </DialogDescription>
            </div>
            <p className="text-center text-xs leading-relaxed text-muted-foreground">
              文档较大时可能需要一些时间，请保持在 App 内；导出中无法关闭。
            </p>
          </div>
        )}

        {state?.status === 'done' && (
          <>
            <div className="flex flex-col items-center gap-5 px-2">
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
              <DialogHeader className="space-y-2 text-center">
                <DialogTitle className="text-lg">
                  {state.webPrinted ? '已打开打印对话框' : '导出完成'}
                </DialogTitle>
                {state.webPrinted && <DialogDescription>请选择“另存为 PDF”保存</DialogDescription>}
              </DialogHeader>
            </div>

            {!state.webPrinted && (
              <div className="flex items-start gap-4 rounded-xl bg-muted/40 p-4">
                <FileText className="size-5 shrink-0 text-primary" />
                <div className="min-w-0 space-y-1.5">
                  <p className="break-all text-sm font-medium leading-5 text-foreground">
                    {state.filename}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatBytes(state.sizeBytes)}
                    {state.pages ? ` · ${state.pages} 页` : ''}
                  </p>
                  <p className="text-xs text-muted-foreground">已保存到{state.location}</p>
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

            <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-end sm:gap-2 sm:space-x-0">
              {state.uri && (
                <>
                  <Button className={ACTION_BUTTON} onClick={() => onShare(state.uri as string)}>
                    <Share2 className="size-5" strokeWidth={2} />
                    分享
                  </Button>
                  <Button
                    variant="outline"
                    className={ACTION_BUTTON}
                    onClick={() => onOpen(state.uri as string)}
                  >
                    <ExternalLink className="size-5" strokeWidth={2} />
                    打开
                  </Button>
                </>
              )}
              <Button variant="outline" className={ACTION_BUTTON} onClick={onClose}>
                <X className="size-5" strokeWidth={2} />
                关闭
              </Button>
            </DialogFooter>
          </>
        )}

        {state?.status === 'error' && (
          <>
            <div className="flex flex-col items-center gap-5 px-2">
              <StatusBadge tone="error">
                <TriangleAlert className="size-7 text-amber-600" strokeWidth={2} />
              </StatusBadge>
              <DialogHeader className="space-y-2 text-center">
                <DialogTitle className="text-lg">导出失败</DialogTitle>
                <DialogDescription>{state.message}</DialogDescription>
              </DialogHeader>
            </div>
            <p className="text-center text-xs leading-relaxed text-muted-foreground">
              请重试；若持续失败，可先下载原文档。
            </p>
            {state.detail && state.detail !== state.message && (
              <details className="rounded-lg bg-muted/40 p-3">
                <summary className="cursor-pointer text-xs text-muted-foreground">
                  查看错误详情（可截图发给开发者）
                </summary>
                <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all text-xs text-muted-foreground">
                  {state.detail}
                </pre>
              </details>
            )}
            <DialogFooter className="flex-col gap-2 sm:flex-row sm:justify-end sm:gap-2 sm:space-x-0">
              <Button className={ACTION_BUTTON} onClick={onRetry}>
                <RotateCcw className="size-5" strokeWidth={2} />
                重试
              </Button>
              <Button variant="outline" className={ACTION_BUTTON} onClick={onClose}>
                <X className="size-5" strokeWidth={2} />
                关闭
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

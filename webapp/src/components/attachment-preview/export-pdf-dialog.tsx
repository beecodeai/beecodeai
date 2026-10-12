import { ExternalLink, FileText, Loader2, Share2 } from 'lucide-react'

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
  | { status: 'error'; message: string }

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
        className="gap-6 sm:max-w-md"
        onInteractOutside={(event) => {
          // 生成中不可关闭：底层插件调用无法取消，允许关闭会误导。
          if (exporting) event.preventDefault()
        }}
      >
        {state?.status === 'exporting' && (
          <div className="flex flex-col items-center gap-5 px-2 py-10">
            <div className="flex size-14 items-center justify-center rounded-full bg-primary/10">
              <Loader2 className="size-7 animate-spin text-primary" />
            </div>
            <div className="space-y-2 text-center">
              <DialogTitle className="text-base">正在生成 PDF…</DialogTitle>
              <DialogDescription className="line-clamp-2 break-all text-sm">
                {state.filename}
              </DialogDescription>
            </div>
          </div>
        )}

        {state?.status === 'done' && (
          <>
            <DialogHeader className="space-y-2">
              <DialogTitle>{state.webPrinted ? '已打开打印对话框' : '导出完成'}</DialogTitle>
              <DialogDescription>
                {state.webPrinted
                  ? '请选择“另存为 PDF”保存'
                  : '文件已保存到本机，可直接分享或打开。'}
              </DialogDescription>
            </DialogHeader>

            {!state.webPrinted && (
              <div className="flex items-start gap-4 rounded-xl border border-border bg-muted/40 p-4">
                <FileText className="mt-0.5 size-5 shrink-0 text-primary" />
                <div className="min-w-0 space-y-1.5">
                  <p className="break-all text-sm font-medium text-foreground">{state.filename}</p>
                  <p className="text-xs text-muted-foreground">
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

            <DialogFooter className="flex-col gap-2 sm:flex-row sm:gap-2">
              {/* 按已批准线框图：关闭=次要（ghost）、打开=outline、分享=主按钮。 */}
              <Button
                variant="ghost"
                className="h-11 w-full text-muted-foreground sm:w-auto"
                onClick={onClose}
              >
                关闭
              </Button>
              {state.uri && (
                <>
                  <Button
                    variant="outline"
                    className="h-11 w-full sm:w-auto"
                    onClick={() => onOpen(state.uri as string)}
                  >
                    <ExternalLink className="size-5" strokeWidth={2} />
                    打开
                  </Button>
                  <Button
                    className="h-11 w-full sm:w-auto"
                    onClick={() => onShare(state.uri as string)}
                  >
                    <Share2 className="size-5" strokeWidth={2} />
                    分享
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}

        {state?.status === 'error' && (
          <>
            <DialogHeader className="space-y-2">
              <DialogTitle>导出失败</DialogTitle>
              <DialogDescription>{state.message}</DialogDescription>
            </DialogHeader>
            <DialogFooter className="flex-col gap-2 sm:flex-row sm:gap-2">
              <Button
                variant="ghost"
                className="h-11 w-full text-muted-foreground sm:w-auto"
                onClick={onClose}
              >
                关闭
              </Button>
              <Button className="h-11 w-full sm:w-auto" onClick={onRetry}>
                重试
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

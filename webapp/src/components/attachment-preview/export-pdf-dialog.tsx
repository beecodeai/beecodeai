import { ExternalLink, Loader2, Share2 } from 'lucide-react'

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
        onInteractOutside={(event) => {
          // 生成中不可关闭：底层插件调用无法取消，允许关闭会误导。
          if (exporting) event.preventDefault()
        }}
      >
        {state?.status === 'exporting' && (
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" />
              正在生成 PDF…
            </DialogTitle>
            <DialogDescription>{state.filename}</DialogDescription>
          </DialogHeader>
        )}

        {state?.status === 'done' && (
          <>
            <DialogHeader>
              <DialogTitle>{state.webPrinted ? '已打开打印对话框' : '导出完成'}</DialogTitle>
              <DialogDescription>
                {state.webPrinted
                  ? '请选择“另存为 PDF”保存'
                  : `${state.filename} · ${formatBytes(state.sizeBytes)}${state.pages ? ` · ${state.pages} 页` : ''} · 已保存到${state.location}`}
              </DialogDescription>
            </DialogHeader>
            {state.truncated && !state.webPrinted && (
              <p className="text-sm text-muted-foreground">
                文档较长，已导出约 {state.pages} 页内容
              </p>
            )}
            {state.failedImages > 0 && (
              <p className="text-sm text-muted-foreground">
                {state.failedImages} 张图片未能加载，已用占位
              </p>
            )}
            <DialogFooter>
              {/* 按已批准线框图：关闭=次要（ghost）、打开=outline、分享=主按钮。 */}
              <Button variant="ghost" onClick={onClose}>
                关闭
              </Button>
              {state.uri && (
                <>
                  <Button variant="outline" onClick={() => onOpen(state.uri as string)}>
                    <ExternalLink />
                    打开
                  </Button>
                  <Button onClick={() => onShare(state.uri as string)}>
                    <Share2 />
                    分享
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}

        {state?.status === 'error' && (
          <>
            <DialogHeader>
              <DialogTitle>导出失败</DialogTitle>
              <DialogDescription>{state.message}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={onClose}>
                关闭
              </Button>
              <Button onClick={onRetry}>重试</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

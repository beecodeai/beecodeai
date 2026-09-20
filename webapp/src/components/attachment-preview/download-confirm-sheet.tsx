import { useEffect } from 'react'
import { toast } from 'sonner'
import { getFileIcon } from '@/components/tasks/attachment-utils'
import { Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { useDownloadConfirmStore } from './download-confirm-store'
import { downloadPreviewFile } from './download-preview-file'

/** App 级单例：所有 Markdown 文件链接的下载确认都汇到这里，APP 与 Web 共用。 */
export function DownloadConfirmSheet() {
  const target = useDownloadConfirmStore((state) => state.target)
  const close = useDownloadConfirmStore((state) => state.close)

  useEffect(() => {
    if (!target) return
    return pushOverlayBackHandler(close)
  }, [target, close])

  const confirm = () => {
    if (!target) return
    close()
    void downloadPreviewFile(target.attachmentSrc, target.filename).catch((cause) => {
      toast.error('下载失败', {
        description: cause instanceof Error ? cause.message : String(cause),
      })
    })
  }

  const Icon = getFileIcon(target?.filename ?? '')
  return (
    <Drawer open={target !== null} onOpenChange={(open) => !open && close()}>
      <DrawerContent aria-describedby={undefined} className="min-h-0">
        <DrawerHeader className="pb-2">
          <DrawerTitle className="text-center">下载文件</DrawerTitle>
        </DrawerHeader>
        <div className="flex items-center gap-3 px-4 py-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
            <Icon className="size-5 text-primary" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1 break-all text-[15px]">{target?.filename}</span>
        </div>
        <DrawerFooter className="pt-3">
          <Button size="lg" onClick={confirm}>
            下载
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

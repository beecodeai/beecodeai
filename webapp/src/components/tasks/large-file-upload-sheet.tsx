/**
 * 大文件上传的两个底部抽屉：
 * - 确认抽屉：选了 >25 MiB 文件时先确认存到哪、完成后去哪；
 * - 操作抽屉：点附件条里的上传卡打开，按状态只给该有的按钮。
 *
 * 关抽屉（下滑 / 遮罩 / 返回 / Esc）不停上传；只有「取消上传」才中止。
 */
import { Button } from '@/components/ui/button'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  formatLargeFileUploadError,
  type LargeFileUploadJob,
} from '@/services/large-file-upload-store.js'
import { formatBytes } from '@/utils/format-bytes'
import { largeFileUploadPercent } from './large-file-upload-card.js'

function progressText(job: LargeFileUploadJob): string {
  return `已传 ${formatBytes(job.offset)} / ${formatBytes(job.size)}（${largeFileUploadPercent(job)}%）`
}

function drawerStatusText(job: LargeFileUploadJob): string {
  switch (job.status) {
    case 'queued':
      return '前一个文件传完后开始'
    case 'uploading':
      return progressText(job)
    case 'retrying':
      return '重试中，不需要操作'
    case 'paused':
      return '多次重试失败，已暂停'
    case 'failed':
      return `上传失败：${formatLargeFileUploadError(job.error)}`
    default:
      return ''
  }
}

export function LargeFileUploadSheet({
  open,
  job,
  onClose,
  onCancel,
  onResume,
  onRetry,
}: {
  open: boolean
  job: LargeFileUploadJob
  onClose: () => void
  onCancel: () => void
  onResume: () => void
  onRetry: () => void
}) {
  const showProgress =
    job.status === 'uploading' || job.status === 'retrying' || job.status === 'paused'
  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DrawerContent aria-describedby={undefined}>
        <DrawerHeader className="pb-1 text-center sm:text-center">
          <DrawerTitle className="text-[17px]">上传大文件</DrawerTitle>
        </DrawerHeader>

        <div className="mx-4 mt-3 rounded-lg bg-[#F8F8F8] px-3 py-2.5">
          <div className="break-all text-[13px] leading-5 text-[#1f2937]">{job.filename}</div>
          <div className="mt-0.5 text-[12px] leading-5 text-[#667085]">{drawerStatusText(job)}</div>
        </div>

        {showProgress && (
          <div className="mx-4 mt-3 h-1 overflow-hidden rounded bg-[#eef1f4]">
            <div
              className="h-full rounded bg-[#1976d2]"
              style={{ width: `${largeFileUploadPercent(job)}%` }}
            />
          </div>
        )}

        <DrawerFooter className="pt-3">
          {job.status === 'paused' && (
            <Button className="h-11 w-full" onClick={onResume}>
              继续上传
            </Button>
          )}
          {job.status === 'failed' && (
            <Button className="h-11 w-full" onClick={onRetry}>
              重试上传
            </Button>
          )}
          <Button variant="secondary" className="h-11 w-full" onClick={onCancel}>
            取消上传
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

export function LargeFileUploadConfirmSheet({
  open,
  files,
  onCancel,
  onConfirm,
}: {
  open: boolean
  files: File[]
  onCancel: () => void
  onConfirm: () => void
}) {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <DrawerContent aria-describedby={undefined}>
        <DrawerHeader className="pb-1 text-center sm:text-center">
          <DrawerTitle className="text-[17px]">上传大文件</DrawerTitle>
          <DrawerDescription className="mt-1 text-[13px]">
            已选 {files.length} 个 · 共 {formatBytes(totalBytes)}
          </DrawerDescription>
        </DrawerHeader>

        <div className="max-h-[32vh] space-y-2 overflow-y-auto px-4 py-3">
          {files.map((file) => (
            <div
              key={`${file.name}-${file.size}-${file.lastModified}`}
              className="rounded-lg bg-[#F8F8F8] px-3 py-2.5"
            >
              <div className="break-all text-[13px] leading-5 text-[#1f2937]">{file.name}</div>
              <div className="mt-0.5 text-[12px] leading-5 text-[#667085]">
                {formatBytes(file.size)}
              </div>
            </div>
          ))}
        </div>

        <p className="px-4 text-[13px] leading-5 text-[#667085]">
          文件保存到运行任务的电脑上，上传完成后加入输入框。
        </p>

        <DrawerFooter className="pt-2">
          <Button className="h-11 w-full" onClick={onConfirm}>
            上传
          </Button>
          <Button variant="secondary" className="h-11 w-full" onClick={onCancel}>
            取消
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

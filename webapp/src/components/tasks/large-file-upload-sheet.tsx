/**
 * 大文件上传的两个底部抽屉：
 * - 确认抽屉：选了 >10 MiB 文件时先确认存到哪、完成后去哪；
 * - 操作抽屉：点附件条里的上传卡打开，按状态只给该有的按钮。
 *
 * 关抽屉（下滑 / 遮罩 / 返回 / Esc）不停上传；只有「取消上传」才中止。
 */
import { useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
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

/** 源文件不可读：重试一定再失败，只留「取消上传」并提示重新分享。 */
function isSourceGone(job: LargeFileUploadJob): boolean {
  return job.status === 'failed' && job.error?.code === 'SourceGone'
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
  /** 关闭后上层会清空它；收起动画期间沿用最后一次的任务内容。 */
  job: LargeFileUploadJob | null
  onClose: () => void
  onCancel: () => void
  onResume: () => void
  onRetry: () => void
}) {
  const lastJobRef = useRef<LargeFileUploadJob | null>(null)
  if (open && job) lastJobRef.current = job
  const shownJob = job ?? lastJobRef.current
  if (!shownJob) return null
  const showProgress =
    shownJob.status === 'uploading' ||
    shownJob.status === 'retrying' ||
    shownJob.status === 'paused'
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      variant="content"
      title="上传大文件"
      bodyClassName="px-6 pt-4 pb-6"
      footer={
        <>
          {shownJob.status === 'paused' && (
            <Button size="lg" onClick={onResume}>
              继续上传
            </Button>
          )}
          {shownJob.status === 'failed' && !isSourceGone(shownJob) && (
            <Button size="lg" onClick={onRetry}>
              重试上传
            </Button>
          )}
          <Button variant="secondary" size="lg" onClick={onCancel}>
            取消上传
          </Button>
        </>
      }
    >
      <div className="rounded-lg bg-[#F8F8F8] px-3 py-2.5">
        <div className="break-all text-[13px] leading-5 text-[#1f2937]">{shownJob.filename}</div>
        <div className="mt-0.5 text-[12px] leading-5 text-[#667085]">
          {drawerStatusText(shownJob)}
        </div>
        {isSourceGone(shownJob) && (
          <div className="mt-1 text-[12px] leading-5 text-[#667085]">
            重新分享这个文件会重新读取一次；已写入电脑的部分会保留。
          </div>
        )}
      </div>

      {showProgress && (
        <div className="mt-3 h-1 overflow-hidden rounded bg-[#eef1f4]">
          <div
            className="h-full rounded bg-[#1976d2]"
            style={{ width: `${largeFileUploadPercent(shownJob)}%` }}
          />
        </div>
      )}
    </Modal>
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
  // 关闭后上层会清空文件列表；收起动画期间沿用最后一次的内容。
  const lastFilesRef = useRef<File[]>([])
  if (open) lastFilesRef.current = files
  const shownFiles = open ? files : lastFilesRef.current
  const totalBytes = shownFiles.reduce((sum, file) => sum + file.size, 0)
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      variant="confirm"
      title="上传大文件"
      description={`已选 ${shownFiles.length} 个 · 共 ${formatBytes(totalBytes)}`}
      bodyClassName="px-0 py-0"
      footer={
        <>
          <Button className="h-11 w-full" onClick={onConfirm}>
            上传
          </Button>
          <Button variant="secondary" className="h-11 w-full" onClick={onCancel}>
            取消
          </Button>
        </>
      }
    >
      <div className="max-h-[32vh] space-y-2 overflow-y-auto px-4 py-3">
        {shownFiles.map((file) => (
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
        文件保存在运行任务的电脑上，任务关闭后不可用；上传完成后加入输入框。
      </p>
    </Modal>
  )
}

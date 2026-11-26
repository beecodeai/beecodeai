/**
 * 64px 大文件上传卡（附件条里）。
 *
 * 只报状态，不放 × 和操作按钮：误触取消 1 GB 的代价太大，
 * 所有操作都在点开后的抽屉里。环形进度 + 文件名 + 百分比/状态。
 */
import type { LargeFileUploadJob } from '@/services/large-file-upload-store.js'
import { getFileIcon, truncateName } from './attachment-utils.js'

const RING_RADIUS = 15
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

export function largeFileUploadPercent(job: Pick<LargeFileUploadJob, 'offset' | 'size'>): number {
  if (job.size <= 0) return 0
  return Math.min(100, Math.max(0, Math.floor((job.offset / job.size) * 100)))
}

function statusText(job: LargeFileUploadJob): string {
  switch (job.status) {
    case 'queued':
      return '等待中'
    case 'uploading':
      return `${largeFileUploadPercent(job)}%`
    case 'retrying':
      return '重试中'
    case 'paused':
      return '已暂停'
    case 'failed':
      return '失败'
    default:
      return ''
  }
}

export function LargeFileUploadCard({
  job,
  onOpen,
}: {
  job: LargeFileUploadJob
  onOpen: () => void
}) {
  const percent = largeFileUploadPercent(job)
  const failed = job.status === 'failed'
  const paused = job.status === 'paused'
  const Icon = getFileIcon(job.filename)
  const ringColor = failed ? '#d93025' : paused ? '#c4c9d1' : '#1976d2'

  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`查看上传：${job.filename}`}
      className={`relative flex h-16 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl border ${
        failed ? 'border-red-200 bg-red-50' : 'border-[#F0F0F0] bg-[#F8F8F8]'
      }`}
    >
      <span className="relative block h-[26px] w-[26px]">
        <svg
          width="26"
          height="26"
          viewBox="0 0 36 36"
          aria-hidden="true"
          style={{ transform: 'rotate(-90deg)' }}
        >
          <circle cx="18" cy="18" r={RING_RADIUS} fill="none" stroke="#e8ebef" strokeWidth="3" />
          <circle
            cx="18"
            cy="18"
            r={RING_RADIUS}
            fill="none"
            stroke={ringColor}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={RING_CIRCUMFERENCE * (1 - percent / 100)}
          />
        </svg>
        <span
          className={`absolute inset-0 flex items-center justify-center ${
            failed ? 'text-[#9f2d24]' : paused ? 'text-[#98a2b3]' : 'text-[#1976d2]'
          }`}
        >
          <Icon size={12} aria-hidden="true" />
        </span>
      </span>
      <span className="w-full max-w-[56px] truncate px-1 text-center text-[9px] leading-[11px] text-[#666]">
        {truncateName(job.filename, 8)}
      </span>
      <span
        className={`text-[9px] leading-[11px] tabular-nums ${
          failed ? 'text-[#9f2d24]' : paused ? 'text-[#98a2b3]' : 'text-[#888]'
        }`}
      >
        {statusText(job)}
      </span>
    </button>
  )
}

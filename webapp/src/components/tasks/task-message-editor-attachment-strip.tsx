/**
 * 编辑器附件条：暂存附件瓦片（图片 / 文件 / 临时凭证）+ 大文件上传卡。
 *
 * 只负责展示与回调；上传状态由 use-inline-attachment-uploads / use-large-file-uploads 持有。
 */
import { KeyRound, X } from 'lucide-react'
import type { LargeFileUploadJob } from '@/services/large-file-upload-store.js'
import {
  isStagedModelProviderAttachment,
  type TaskDraftAttachment,
} from '@/services/task-draft-store.js'
import { formatBytes } from '@/utils/format-bytes'
import { getFileIcon, truncateName } from './attachment-utils.js'
import { LargeFileUploadCard } from './large-file-upload-card.js'

export function TaskMessageEditorAttachmentStrip({
  attachments,
  disabled,
  largeFiles,
  onRemove,
  onOpenLargeFile,
}: {
  attachments: TaskDraftAttachment[]
  disabled: boolean
  largeFiles: LargeFileUploadJob[]
  onRemove: (id: string) => void
  onOpenLargeFile: (jobId: string) => void
}) {
  // 模型配置暂存项在编辑器上方用 chip 展示，不进文件/图片瓦片条。
  const visibleAttachments = attachments.filter((att) => !isStagedModelProviderAttachment(att))
  if (visibleAttachments.length === 0 && largeFiles.length === 0) return null

  return (
    <div className="flex items-center gap-2 px-1 pt-2 pb-1 overflow-x-auto">
      {visibleAttachments.map((att) =>
        att.type === 'image' && att.previewData ? (
          <div key={att.id} className="relative shrink-0 group">
            <img
              src={att.previewData}
              alt={att.name}
              className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
            />
            <button
              type="button"
              onClick={() => onRemove(att.id)}
              disabled={disabled}
              className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm disabled:opacity-50"
            >
              <X size={10} />
            </button>
            {att.status === 'staged-temporary-credential' && (
              <span className="absolute bottom-0 left-0 flex items-center rounded-tr bg-white/90 px-1">
                <KeyRound size={12} role="img" aria-label="临时凭证" className="text-[#666]" />
              </span>
            )}
          </div>
        ) : (
          <div key={att.id} className="relative shrink-0 group">
            <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] flex flex-col items-center justify-center gap-0.5 overflow-hidden">
              {(() => {
                const Icon = getFileIcon(att.name)
                return <Icon size={22} className="text-[#999]" />
              })()}
              <span className="text-[10px] text-[#666] leading-tight px-1 text-center truncate w-full">
                {truncateName(att.name, att.status === 'staged-temporary-credential' ? 10 : 6)}
              </span>
              {att.size !== undefined && (
                <span className="text-[9px] text-[#888]">{formatBytes(att.size)}</span>
              )}
              {att.status === 'staged-temporary-credential' && (
                <KeyRound size={12} role="img" aria-label="临时凭证" className="text-[#666]" />
              )}
            </div>
            <button
              type="button"
              onClick={() => onRemove(att.id)}
              disabled={disabled}
              className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm disabled:opacity-50"
            >
              <X size={10} />
            </button>
          </div>
        ),
      )}
      {largeFiles.map((job) => (
        <LargeFileUploadCard key={job.id} job={job} onOpen={() => onOpenLargeFile(job.id)} />
      ))}
    </div>
  )
}

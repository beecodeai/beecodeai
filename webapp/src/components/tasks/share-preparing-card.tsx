/**
 * 系统分享的大文件在读取 content:// 时的占位卡。
 *
 * 只在这一步出现：读成 File 之后立刻交给现有大文件队列，卡片换成真实的进度卡。
 * 尺寸对齐 LargeFileUploadCard（64px），多个文件时用文件名区分，列表不会跳。
 */
import { getFileIcon } from './attachment-utils.js'

export function SharePreparingCard({ name, size }: { name: string; size: number | null }) {
  const Icon = getFileIcon(name)
  return (
    <div
      className="flex h-16 w-16 shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8]"
      title={size === null ? name : `${name} · ${Math.round(size / 1024 / 1024)} MB`}
    >
      <Icon size={22} className="text-[#98a2b3]" strokeWidth={1.8} aria-hidden="true" />
      <span className="w-full truncate px-1 text-center text-[9px] leading-[11px] text-[#667085]">
        {name}
      </span>
      <span className="text-[9px] leading-[11px] text-[#98a2b3]">准备中</span>
    </div>
  )
}

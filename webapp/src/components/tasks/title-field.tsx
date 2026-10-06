/**
 * TitleField — 无边框标题输入
 *
 * 大字号、无边框，与 chat input bar 的 textarea 视觉一致。
 * 可选 below 插槽：在标题输入框下方渲染附加展示内容（如任务标识行）。
 */

import type { ReactNode } from 'react'

interface TitleFieldProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  /** 标题输入框下方的附加内容；不传时保持原有结构 */
  below?: ReactNode
}

export function TitleField({
  value,
  onChange,
  placeholder = '输入任务标题...',
  below,
}: TitleFieldProps) {
  return (
    <div className="px-4 py-3.5">
      <div className="text-[13px] text-muted-foreground mb-1">标题</div>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full text-[17px] leading-[24px] bg-transparent border-0 outline-none placeholder:text-muted-foreground text-foreground"
      />
      {below && <div className="mt-2">{below}</div>}
    </div>
  )
}

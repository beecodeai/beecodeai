/**
 * TitleField — 无边框标题输入
 *
 * 大字号、无边框，与 chat input bar 的 textarea 视觉一致。
 */

interface TitleFieldProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
}

export function TitleField({ value, onChange, placeholder = '输入任务标题...' }: TitleFieldProps) {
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
    </div>
  )
}

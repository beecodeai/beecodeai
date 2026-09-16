import type { FC } from 'react'

interface SectionLabelProps {
  title: string
  subtitle?: string
}

/** 页面级小节标题：位于卡片之外的普通标题，不使用装饰性竖条。 */
export const SectionLabel: FC<SectionLabelProps> = ({ title, subtitle }) => (
  <div className="flex items-baseline gap-2 px-1 pb-2">
    <h2 className="text-[14.5px] font-semibold text-foreground">{title}</h2>
    {subtitle && <span className="text-xs text-muted-foreground">{subtitle}</span>}
  </div>
)

import type { FC } from 'react'

interface SectionHeaderProps {
  title: string
  subtitle?: string
}

export const SectionHeader: FC<SectionHeaderProps> = ({ title, subtitle }) => (
  <div className="flex items-center gap-3 px-4 py-3">
    <div className="w-1 h-5 rounded-full bg-primary" />
    <div>
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
    </div>
  </div>
)

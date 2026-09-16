import type { FC } from 'react'

const PLACEHOLDERS = ['a', 'b', 'c', 'd', 'e', 'f'] as const

/**
 * 首次加载骨架：只覆盖内容区。
 * 筛选卡与报告信息行是真实控件，已经在骨架上方渲染，这里不再重复占位。
 */
export const FirstLoadSkeleton: FC = () => (
  <div className="grid animate-pulse grid-cols-2 gap-2.5">
    {PLACEHOLDERS.map((key) => (
      <div key={key} className="h-28 rounded-2xl bg-background shadow-sm" />
    ))}
  </div>
)

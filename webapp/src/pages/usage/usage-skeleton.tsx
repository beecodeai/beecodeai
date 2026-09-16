import type { FC } from 'react'

/** 首次加载骨架：对齐「筛选卡 + 信息行 + Runtime 小卡片」的最终布局。 */
export const FirstLoadSkeleton: FC = () => (
  <div className="animate-pulse space-y-4">
    <div className="h-32 rounded-2xl bg-background shadow-sm" />
    <div className="grid grid-cols-2 gap-2.5">
      <div className="h-28 rounded-2xl bg-background shadow-sm" />
      <div className="h-28 rounded-2xl bg-background shadow-sm" />
      <div className="h-28 rounded-2xl bg-background shadow-sm" />
      <div className="h-28 rounded-2xl bg-background shadow-sm" />
    </div>
  </div>
)

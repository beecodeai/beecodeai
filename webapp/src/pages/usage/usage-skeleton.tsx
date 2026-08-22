import type { FC } from 'react'

export const FirstLoadSkeleton: FC = () => (
  <div className="space-y-3 p-4 animate-pulse">
    <div className="grid grid-cols-2 gap-3">
      <div className="h-28 rounded-xl bg-muted" />
      <div className="h-28 rounded-xl bg-muted" />
    </div>
    <div className="h-12 rounded-lg bg-muted" />
    <div className="h-12 rounded-lg bg-muted" />
    <div className="h-12 rounded-lg bg-muted" />
  </div>
)

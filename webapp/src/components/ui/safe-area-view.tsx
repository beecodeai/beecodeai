import type * as React from 'react'
import { cn } from '@/lib/utils'

type SafeEdge = 'top' | 'bottom' | 'left' | 'right'

export interface SafeAreaViewProps extends React.HTMLAttributes<HTMLDivElement> {
  edges?: SafeEdge[]
}

const edgeStyles: Record<SafeEdge, string> = {
  top: 'pt-[var(--safe-area-top)]',
  bottom: 'pb-[var(--safe-area-bottom)]',
  left: 'pl-[var(--safe-area-left)]',
  right: 'pr-[var(--safe-area-right)]',
}

function SafeAreaView({
  className,
  edges = ['top', 'bottom', 'left', 'right'],
  ...props
}: SafeAreaViewProps) {
  return (
    <div
      className={cn(
        edges.map((e) => edgeStyles[e]),
        className,
      )}
      {...props}
    />
  )
}

export type { SafeEdge }
export { SafeAreaView }

import type { ReactNode } from 'react'
import { estimateTokens } from '@/lib/token-estimator'
import type { ContentBlock } from '@/types/chat'

function textForBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'user_message':
    case 'text':
    case 'thinking':
      return block.content
    case 'tool_use':
      return [block.input, block.result].filter(Boolean).join('\n')
    case 'system':
      return [block.headline, block.detail].filter(Boolean).join('\n')
    case 'subagent':
      return [block.description, ...block.blocks.map(textForBlock)].filter(Boolean).join('\n')
  }
}

function formatTime(timestamp: number | undefined): string {
  if (timestamp === undefined) return '—'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function formatTokenEstimate(tokens: number): string | null {
  if (tokens <= 1000) return null
  const kiloTokens = tokens / 1000
  return `~${kiloTokens >= 10 ? kiloTokens.toFixed(0) : kiloTokens.toFixed(1)}K`
}

export function TimelineEventRow({
  block,
  children,
  isLast,
}: {
  block: ContentBlock
  children: ReactNode
  isLast: boolean
}) {
  const text = textForBlock(block)
  const tokens = estimateTokens(text)
  const tokenLabel = formatTokenEstimate(tokens)
  return (
    <div className="grid grid-cols-[3.5rem_0.75rem_minmax(0,1fr)] px-2 py-1">
      <div className="pt-2 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
        {formatTime(block.occurredAt)}
      </div>
      <div className="relative" aria-hidden="true">
        <span
          data-testid="timeline-marker"
          className="absolute left-1/2 top-[0.7rem] h-2 w-2 -translate-x-1/2 rounded-full bg-muted-foreground"
        />
        {!isLast && (
          <span
            data-testid="timeline-connector"
            className="absolute left-1/2 top-[1.2rem] bottom-[-0.75rem] w-px -translate-x-1/2 bg-muted-foreground/45"
          />
        )}
      </div>
      <div className="relative min-w-0 overflow-hidden rounded-xl bg-white [&>div>div:first-child]:pr-16">
        {tokenLabel && (
          <span className="pointer-events-none absolute right-8 top-2 z-10 font-mono text-[10px] tabular-nums text-muted-foreground">
            {tokenLabel}
          </span>
        )}
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  )
}

export { formatTokenEstimate }

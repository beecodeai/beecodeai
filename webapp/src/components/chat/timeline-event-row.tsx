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
}: {
  block: ContentBlock
  children: ReactNode
}) {
  const text = textForBlock(block)
  const tokens = estimateTokens(text)
  const tokenLabel = formatTokenEstimate(tokens)
  return (
    <div className="mx-2 my-1 min-w-0 overflow-hidden rounded-xl bg-white">
      <div className="relative min-w-0 [&>div>div:first-child]:pr-24">
        <div className="pointer-events-none absolute right-8 top-2 z-10 flex items-center gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
          <span>{formatTime(block.occurredAt)}</span>
          {tokenLabel && <span>{tokenLabel}</span>}
        </div>
        {children}
      </div>
    </div>
  )
}

export { formatTokenEstimate }

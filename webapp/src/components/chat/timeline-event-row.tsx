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

export function TimelineEventRow({
  block,
  children,
}: {
  block: ContentBlock
  children: ReactNode
}) {
  const text = textForBlock(block)
  const tokens = estimateTokens(text)
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-2 px-2 py-1">
      <div className="relative pt-2 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
        <span>{formatTime(block.occurredAt)}</span>
        <span className="absolute -right-[0.8rem] top-2.5 h-2 w-2 rounded-full border-2 border-muted/70 bg-background" />
        <span className="absolute -right-[0.45rem] top-4 bottom-[-0.75rem] w-px bg-border/60 last:hidden" />
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-start gap-1">
          <div className="min-w-0 flex-1">{children}</div>
          {tokens > 20 && (
            <span className="shrink-0 pt-2 text-[10px] tabular-nums text-muted-foreground">
              ~{tokens} tokens
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

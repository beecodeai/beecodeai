import { createContext, type ReactNode, useContext } from 'react'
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

interface TimelineEventMeta {
  time: string
  tokenLabel: string | null
}

const TimelineEventMetaContext = createContext<TimelineEventMeta | null>(null)

export function useTimelineEventMeta(): TimelineEventMeta | null {
  return useContext(TimelineEventMetaContext)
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
    <div className="min-w-0 px-2 py-1">
      <TimelineEventMetaContext.Provider value={{ time: formatTime(block.occurredAt), tokenLabel }}>
        {children}
      </TimelineEventMetaContext.Provider>
    </div>
  )
}

export { formatTokenEstimate }

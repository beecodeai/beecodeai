/**
 * EventBlockView — 事件消息（如"压缩上下文"）
 */
import { Loader2 } from 'lucide-react'
import type { EventBlock } from '@/types/chat'

export function EventBlockView({ block }: { block: EventBlock }) {
  return (
    <div className="rounded-lg bg-white px-3 py-2 text-xs text-muted-foreground flex items-center gap-2">
      <Loader2 size={12} className="animate-spin" />
      <span>{block.content}</span>
    </div>
  )
}

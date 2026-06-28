/**
 * ThinkingBlockView — 思考过程（紧凑折叠设计）
 */
import { Lightbulb } from 'lucide-react'
import type { ThinkingBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

interface ThinkingBlockViewProps {
  block: ThinkingBlock
  expanded: boolean
  onToggle: () => void
}

export function ThinkingBlockView({ block, expanded, onToggle }: ThinkingBlockViewProps) {
  const preview = block.content.slice(0, 60).replace(/\n/g, ' ')

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<Lightbulb size={14} className="text-amber-500 shrink-0" />}
      title={preview}
      expandedTitle={<span className="text-muted-foreground">思考过程</span>}
    >
      <div className="px-0 pb-0 text-xs text-muted-foreground font-mono whitespace-pre-wrap break-words max-h-60 overflow-auto">
        {block.content}
      </div>
    </CollapsibleCard>
  )
}

/**
 * SubagentBlockView — 子代理（由 tool_use(Agent) 驱动）
 */
import { Bot, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { SubagentBlock, ThinkingBlock, ToolUseBlock } from '@/types/chat'
import { getToolSummary } from '@/utils/tool-summary'
import { CollapsibleCard } from '../collapsible-card'
import { ToolIcon } from '../tool-icon'

interface SubagentBlockViewProps {
  block: SubagentBlock
  expanded: boolean
  onToggle: () => void
}

export function SubagentBlockView({ block, expanded, onToggle }: SubagentBlockViewProps) {
  const statusConfig =
    block.status === 'running'
      ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success' }
      : block.status === 'completed'
        ? { bg: 'bg-success/10', border: 'border-success/30', text: 'text-success' }
        : block.status === 'failed'
          ? { bg: 'bg-destructive/10', border: 'border-destructive/30', text: 'text-destructive' }
          : { bg: 'bg-muted', border: 'border-border', text: 'text-muted-foreground' }

  const badge =
    block.status === 'running' ? (
      <Loader2 size={12} className="animate-spin text-primary shrink-0" />
    ) : undefined

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<Bot size={14} className="text-muted-foreground shrink-0" />}
      title={block.status === 'completed' && block.summary ? block.summary : block.description}
      badge={badge}
      showDivider
      className={cn('border', statusConfig.bg, statusConfig.border)}
      headerClassName="hover:bg-black/5"
    >
      {/* Progress bar for running state */}
      {block.status === 'running' && (
        <div className="h-0.5 bg-border -mx-3.5">
          <div className="h-full bg-primary animate-pulse rounded-full" style={{ width: '60%' }} />
        </div>
      )}
      {/* Completed summary */}
      {block.status === 'completed' && block.summary && (
        <div className="text-xs text-muted-foreground truncate">{block.summary}</div>
      )}
      {/* Usage stats */}
      {block.usage && (
        <div className="text-xs text-muted-foreground flex gap-3">
          <span>{block.usage.totalTokens} tokens</span>
          <span>{block.usage.toolUses} 工具</span>
          <span>{(block.usage.durationMs / 1000).toFixed(1)}s</span>
        </div>
      )}
      {/* Subagent messages */}
      {block.blocks.length > 0 && (
        <div className="space-y-1.5">
          {block.blocks.map((subBlock) => (
            <div key={subBlock.id} className="text-xs">
              {subBlock.type === 'text' && (
                <div className="bg-muted/50 rounded-lg px-2.5 py-1.5 whitespace-pre-wrap break-words text-foreground">
                  {subBlock.content}
                </div>
              )}
              {subBlock.type === 'thinking' && (
                <div className="bg-muted/30 rounded-lg px-2.5 py-1.5 italic text-muted-foreground/70 whitespace-pre-wrap break-words">
                  {(subBlock as ThinkingBlock).content.slice(0, 200)}
                  {(subBlock as ThinkingBlock).content.length > 200 && '...'}
                </div>
              )}
              {subBlock.type === 'tool_use' &&
                (() => {
                  const tb = subBlock as ToolUseBlock
                  return (
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <ToolIcon toolName={tb.toolName} size={12} className="shrink-0" />
                      <span className="font-medium text-foreground">{tb.toolName}</span>
                      <span className="truncate">{getToolSummary(tb.toolName, tb.input)}</span>
                    </div>
                  )
                })()}
            </div>
          ))}
        </div>
      )}
    </CollapsibleCard>
  )
}

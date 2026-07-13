/**
 * SubagentBlockView — V4
 *
 * 子代理容器：显示内部 messages + 运行状态
 */

import { Bot, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { SubagentBlock, ThinkingBlock, ToolUseBlock } from '@/types/chat'
import { CollapsibleCard } from '../collapsible-card'

interface SubagentBlockViewProps {
  block: SubagentBlock
  expanded: boolean
  onToggle: () => void
}

function formatElapsed(durationMs: number): string {
  return `${Math.floor(durationMs / 1000)} 秒`
}

export function SubagentBlockView({ block, expanded, onToggle }: SubagentBlockViewProps) {
  const statusConfig =
    block.status === 'running'
      ? { bg: 'bg-success/10', border: 'border-success/30' }
      : block.status === 'completed'
        ? { bg: 'bg-muted/30', border: 'border-border' }
        : { bg: 'bg-destructive/10', border: 'border-destructive/30' }

  const badge =
    block.status === 'running' ? (
      <Loader2 size={12} className="animate-spin text-primary shrink-0" />
    ) : undefined

  const statusLabel =
    block.status === 'running' ? '运行中' : block.status === 'completed' ? '已完成' : '失败'

  return (
    <CollapsibleCard
      expanded={expanded}
      onToggle={onToggle}
      icon={<Bot size={14} className="text-muted-foreground shrink-0" />}
      title={`${block.description || 'Subagent'}${block.progress ? ` · ${block.progress.description}` : ''} · ${statusLabel}`}
      badge={badge}
      showDivider
      className={cn('border', statusConfig.bg, statusConfig.border)}
      headerClassName="hover:bg-black/5"
    >
      {block.progress && (
        <div className="mb-2 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground">
          <div className="break-words text-foreground">{block.progress.description}</div>
          <div className="mt-0.5">
            {block.progress.toolName ? `${block.progress.toolName} · ` : ''}
            {block.progress.toolUses} 次工具调用 · {formatElapsed(block.progress.durationMs)}
          </div>
        </div>
      )}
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
                <div className="text-muted-foreground italic px-1">
                  {(subBlock as ThinkingBlock).content.length > 200
                    ? `${(subBlock as ThinkingBlock).content.slice(0, 200)}...`
                    : (subBlock as ThinkingBlock).content}
                </div>
              )}
              {subBlock.type === 'tool_use' && (
                <div className="text-muted-foreground px-1">
                  🔧 {(subBlock as ToolUseBlock).toolName}
                </div>
              )}
              {subBlock.type === 'system' && (
                <div className="text-muted-foreground px-1">
                  {(subBlock as { headline: string }).headline}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {block.blocks.length === 0 && block.status === 'running' && (
        <div className="text-xs text-muted-foreground">等待子代理输出...</div>
      )}
    </CollapsibleCard>
  )
}

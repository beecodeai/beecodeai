/**
 * TurnView — 渲染一个对话轮次（用户消息 + 助手回复）
 *
 * 支持 collapsed/expanded 两种显示模式。
 * collapsed 模式下 assistant 部分只显示 max-height 160px 的内容 + 统计栏。
 */

import { ChevronDown, ChevronRight } from 'lucide-react'
import { useCallback, useMemo } from 'react'
import type { ContentBlock, Turn } from '@/types/chat'
import { AssistantBubble, UserBubble } from './chat-bubble'

// ---------------------------------------------------------------------------
// Block type counting for stats bar
// ---------------------------------------------------------------------------

interface BlockStats {
  thinking: number
  toolUse: number
  subagent: number
  plan: number
  permission: number
}

function countBlocks(blocks: ContentBlock[]): BlockStats {
  const stats: BlockStats = { thinking: 0, toolUse: 0, subagent: 0, plan: 0, permission: 0 }
  for (const b of blocks) {
    if (b.type === 'thinking') stats.thinking++
    else if (b.type === 'tool_use') stats.toolUse++
    else if (b.type === 'subagent') stats.subagent++
    else if (b.type === 'plan') stats.plan++
    else if (b.type === 'permission') stats.permission++
  }
  return stats
}

function formatStats(stats: BlockStats): string {
  const parts: string[] = []
  if (stats.thinking) parts.push(`${stats.thinking}个思考`)
  if (stats.toolUse) parts.push(`${stats.toolUse}个工具`)
  if (stats.subagent) parts.push(`${stats.subagent}个子代理`)
  if (stats.plan) parts.push(`${stats.plan}个计划`)
  if (stats.permission) parts.push(`${stats.permission}个审批`)
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// StatsBar
// ---------------------------------------------------------------------------

interface StatsBarProps {
  blocks: ContentBlock[]
  expanded: boolean
  onToggle: () => void
}

function StatsBar({ blocks, expanded, onToggle }: StatsBarProps) {
  const stats = countBlocks(blocks)
  const summary = formatStats(stats)
  if (!summary) return null

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground px-1 mt-2">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        className="flex items-center gap-1 hover:text-foreground transition-colors cursor-pointer"
      >
        {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{summary}</span>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// TurnView
// ---------------------------------------------------------------------------

interface TurnViewProps {
  turn: Turn
  expanded: boolean
  onToggleTurn: (turnId: string) => void
  isStreaming?: boolean
  expandedBlocks: Set<string>
  onToggleExpand: (blockId: string) => void
  onApprove: (blockId: string) => void
  onDeny: (blockId: string) => void
  onApproveForQuestion: (blockId: string, answers: Record<string, string>) => void
  onElicitation: (blockId: string, response: string) => void
}

export function TurnView({
  turn,
  expanded,
  onToggleTurn,
  isStreaming,
  expandedBlocks,
  onToggleExpand,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
}: TurnViewProps) {
  // The assistant response (state machine 已合并 streaming + orphan 到统一字段)
  const assistantResponse = turn.assistantResponse
  const assistantBlocks = useMemo(
    () => assistantResponse?.blocks || [],
    [assistantResponse?.blocks],
  )
  const hasAssistant = assistantResponse != null

  const handleToggle = useCallback(() => {
    onToggleTurn(turn.id)
  }, [onToggleTurn, turn.id])

  return (
    <div className="px-3 pb-3 animate-message-enter">
      {/* User bubble + Assistant section */}
      <div className="flex flex-col gap-3">
        {turn.userInput?.text && (
          <UserBubble
            content={turn.userInput.text}
            imageUrls={turn.userInput.imageUrls}
            sendStatus={turn.userInput.sendStatus}
          />
        )}

        {/* Assistant section */}
        {hasAssistant &&
          (expanded ? (
            // Expanded: full content + stats bar
            <div>
              <AssistantBubble
                blocks={assistantBlocks}
                isStreaming={isStreaming}
                expandedBlocks={expandedBlocks}
                onToggleExpand={onToggleExpand}
                onApprove={onApprove}
                onDeny={onDeny}
                onApproveForQuestion={onApproveForQuestion}
                onElicitation={onElicitation}
              />
              <StatsBar blocks={assistantBlocks} expanded={expanded} onToggle={handleToggle} />
            </div>
          ) : (
            // Collapsed: max-height scrollable container, block-level state stays independent
            <div>
              <div className="max-h-[50vh] overflow-y-auto">
                <AssistantBubble
                  blocks={assistantBlocks}
                  isStreaming={isStreaming}
                  expandedBlocks={expandedBlocks}
                  onToggleExpand={onToggleExpand}
                  onApprove={onApprove}
                  onDeny={onDeny}
                  onApproveForQuestion={onApproveForQuestion}
                  onElicitation={onElicitation}
                />
              </div>
              <StatsBar blocks={assistantBlocks} expanded={expanded} onToggle={handleToggle} />
            </div>
          ))}
      </div>
    </div>
  )
}

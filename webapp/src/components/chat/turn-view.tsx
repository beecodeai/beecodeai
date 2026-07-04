/**
 * TurnView — 渲染一个对话轮次（用户消息 + 助手回复）
 *
 * 所有 turn 始终展开显示完整内容。
 */

import { useMemo } from 'react'
import type { Turn } from '@/types/chat'
import { AssistantBubble, UserBubble } from './chat-bubble'

// ---------------------------------------------------------------------------
// TurnView
// ---------------------------------------------------------------------------

interface TurnViewProps {
  turn: Turn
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
  isStreaming,
  expandedBlocks,
  onToggleExpand,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
}: TurnViewProps) {
  // The assistant response (状态机已合并 streaming + orphan 到统一字段)
  const assistantResponse = turn.assistantResponse
  const assistantBlocks = useMemo(
    () => assistantResponse?.blocks || [],
    [assistantResponse?.blocks],
  )
  const hasAssistant = assistantResponse != null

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

        {/* Assistant section — always expanded */}
        {hasAssistant && (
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
          </div>
        )}
      </div>
    </div>
  )
}

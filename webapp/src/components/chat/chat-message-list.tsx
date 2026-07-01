/**
 * Chat Message List — 消息列表区域
 *
 * 加载状态 / 空状态 / TurnView 列表 / 建议提示按钮
 */
import { AlertCircle, Loader2, MessageSquare, RefreshCw } from 'lucide-react'
import { useMemo } from 'react'
import { Virtuoso } from 'react-virtuoso'
import type { Turn } from '@/types/chat'
import { TurnView } from './turn-view'

interface ChatMessageListProps {
  turns: Turn[]
  expandedTurns: Set<string>
  expandedBlocks: Set<string>
  isStreaming: boolean
  loading: boolean
  /**
   * Session 失效（SDK 死亡 / SessionNotFound / WS 错误）。
   * 当为 true 且无消息时，显示"Session 已失效"空态而非"开始新对话"。
   */
  sessionFailed?: boolean
  /** 是否正在 HTTP 加载消息（初次进入、无缓存数据时） */
  messagesLoading?: boolean
  /** 消息加载错误信息，非空且无缓存数据时展示错误 UI */
  messagesError?: string | null
  /** 重试加载消息的回调 */
  onRetryLoad?: () => void
  suggestedPrompt: string | null
  onToggleTurn: (turnId: string) => void
  onToggleExpand: (blockId: string) => void
  onApprove: (blockId: string) => void
  onDeny: (blockId: string) => void
  onApproveForQuestion: (blockId: string, answers: Record<string, string>) => void
  onElicitation: (blockId: string, value: string) => void
  onUseSuggestedPrompt: (prompt: string) => void
}

export function ChatMessageList({
  turns,
  expandedTurns,
  expandedBlocks,
  isStreaming,
  loading,
  sessionFailed,
  messagesLoading,
  messagesError,
  onRetryLoad,
  suggestedPrompt,
  onToggleTurn,
  onToggleExpand,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
  onUseSuggestedPrompt,
}: ChatMessageListProps) {
  const Footer = useMemo(() => {
    if (!suggestedPrompt || isStreaming) return undefined
    const FooterComp = () => (
      <div className="px-3 pt-2 pb-3">
        <button
          type="button"
          onClick={() => onUseSuggestedPrompt(suggestedPrompt)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-accent-foreground bg-accent hover:bg-accent/70 rounded-full transition-colors"
        >
          <MessageSquare size={12} />
          {suggestedPrompt}
        </button>
      </div>
    )
    return FooterComp
  }, [suggestedPrompt, isStreaming, onUseSuggestedPrompt])

  if ((loading || messagesLoading) && turns.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm gap-2">
        <Loader2 size={16} className="animate-spin" />
        加载中...
      </div>
    )
  }

  if (messagesError && turns.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-4">
        <AlertCircle size={40} className="text-destructive/70" />
        <div>
          <p className="text-base font-medium text-foreground">消息加载失败</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-[260px]">{messagesError}</p>
        </div>
        {onRetryLoad && (
          <button
            type="button"
            onClick={onRetryLoad}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-full bg-primary/10 text-primary hover:bg-primary/20 active:scale-95 transition-all"
          >
            <RefreshCw size={14} />
            重试
          </button>
        )}
      </div>
    )
  }

  if (turns.length === 0) {
    // Session 失效：SDK 启动失败或已退出，显示明确错误状态
    if (sessionFailed) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-3">
          <AlertCircle size={40} className="text-amber-500" />
          <div>
            <p className="text-base font-medium text-foreground">Session 已失效</p>
            <p className="text-xs text-muted-foreground mt-1">
              Agent 启动失败或 SDK 已退出，请重新分配 Agent
            </p>
          </div>
        </div>
      )
    }
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm gap-4 px-6">
        <MessageSquare size={40} className="text-muted/50" />
        <div className="text-center">
          <p className="text-base font-medium text-foreground/40 mb-1">Agent 已就绪</p>
          <p className="text-xs text-muted-foreground">请发送消息开始</p>
        </div>
      </div>
    )
  }

  return (
    <Virtuoso
      className="flex-1 bg-muted/30"
      data={turns}
      initialTopMostItemIndex={999999}
      followOutput={isStreaming ? 'smooth' : undefined}
      computeItemKey={(_index, turn) => turn.id}
      components={{ Footer }}
      itemContent={(index, turn) => (
        <div className="turn-view-container">
          <TurnView
            turn={turn}
            expanded={expandedTurns.has(turn.id)}
            onToggleTurn={onToggleTurn}
            isStreaming={isStreaming && index === turns.length - 1}
            expandedBlocks={expandedBlocks}
            onToggleExpand={onToggleExpand}
            onApprove={onApprove}
            onDeny={onDeny}
            onApproveForQuestion={onApproveForQuestion}
            onElicitation={onElicitation}
          />
        </div>
      )}
    />
  )
}

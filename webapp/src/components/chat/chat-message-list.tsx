/**
 * Chat Message List — 消息列表区域
 *
 * 加载状态 / 空状态 / TurnView 列表 / 建议提示按钮
 *
 * v4.4: loadPhase 区分 HTTP 加载和 WS 订阅阶段，显示不同的加载 UI。
 */
import { AlertCircle, Loader2, MessageSquare, RefreshCw, Wifi } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import type { LoadPhase, LoadTiming } from '@/pages/tasks/use-session-subscription'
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
  /** 当前初始化阶段 */
  loadPhase?: LoadPhase
  /** 各阶段耗时（含 wsStartTime 用于实时计时） */
  loadTiming?: LoadTiming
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

/** 各阶段的全屏 loading 文案 */
const LOADING_LABELS: Record<LoadPhase, string> = {
  idle: '加载中...',
  http: '加载历史消息...',
  'ws-subscribe': '建立实时连接...',
  done: '加载中...',
}

export function ChatMessageList({
  turns,
  expandedTurns,
  expandedBlocks,
  isStreaming,
  loading,
  sessionFailed,
  loadPhase = 'idle',
  loadTiming,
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
  const isInitializing = loadPhase === 'http' || loadPhase === 'ws-subscribe'
  const isWsSubscribing = loadPhase === 'ws-subscribe'

  // WS 订阅阶段的实时已等待秒数
  const [wsElapsedSec, setWsElapsedSec] = useState(0)
  useEffect(() => {
    if (!isWsSubscribing || !loadTiming?.wsStartTime) {
      setWsElapsedSec(0)
      return
    }
    const tick = () =>
      setWsElapsedSec(Math.round((Date.now() - (loadTiming.wsStartTime ?? 0)) / 1000))
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [isWsSubscribing, loadTiming?.wsStartTime])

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

  // ── 全屏 loading（无消息 + 初始化中） ──────────────────────────

  if ((loading || isInitializing) && turns.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm gap-2">
        <Loader2 size={20} className="animate-spin" />
        <span>{LOADING_LABELS[loadPhase]}</span>
      </div>
    )
  }

  // ── 错误状态（无消息） ────────────────────────────────────────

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

  // ── 空状态（无消息 + 非加载） ──────────────────────────────────

  if (turns.length === 0) {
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

  // ── WS 订阅中 + 消息已显示 → 顶部细加载条 ──────────────────────

  const ConnectingBar = isWsSubscribing ? (
    <div className="shrink-0 h-0.5 bg-muted relative overflow-hidden">
      <div className="absolute inset-0 animate-indeterminate-bar bg-primary/60" />
    </div>
  ) : null

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-muted/30">
      {ConnectingBar}
      {isWsSubscribing && (
        <div className="shrink-0 flex items-center gap-1.5 px-3 py-1 text-[11px] text-muted-foreground">
          <Wifi size={11} className="animate-pulse" />
          <span>同步实时消息{wsElapsedSec > 0 ? `... ${wsElapsedSec}s` : '...'}</span>
        </div>
      )}
      {messagesError && !isWsSubscribing && turns.length > 0 && (
        <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-destructive/10 border-b border-destructive/20">
          <div className="flex items-center gap-1.5 text-[11px] text-destructive">
            <AlertCircle size={12} />
            <span>{messagesError}</span>
          </div>
          {onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full bg-destructive/15 text-destructive hover:bg-destructive/25 active:scale-95 transition-all"
            >
              <RefreshCw size={10} />
              重试
            </button>
          )}
        </div>
      )}
      <Virtuoso
        className="flex-1"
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
    </div>
  )
}

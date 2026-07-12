/**
 * Chat Message List — V4 flat block 模型
 *
 * 所有消息统一为 ContentBlock 列表，Virtuoso 直接渲染。
 * 不再有 Turn / TurnView 概念。
 */

import { AlertCircle, Loader2, MessageSquare, RefreshCw, Wifi } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Virtuoso } from 'react-virtuoso'
import type { LoadPhase, LoadTiming } from '@/pages/tasks/use-session-subscription'
import type { ContentBlock } from '@/types/chat'
import { BlockRenderer } from './blocks/block-renderer'

interface ChatMessageListProps {
  blocks: ContentBlock[]
  expandedBlocks: Set<string>
  isStreaming: boolean
  loading: boolean
  sessionFailed?: boolean
  loadPhase?: LoadPhase
  loadTiming?: LoadTiming
  messagesError?: string | null
  onRetryLoad?: () => void
  onToggleExpand: (blockId: string) => void
}

const LOADING_LABELS: Record<LoadPhase, string> = {
  idle: '加载中...',
  http: '加载历史消息...',
  'ws-subscribe': '建立实时连接...',
  done: '加载中...',
}

export function ChatMessageList({
  blocks,
  expandedBlocks,
  isStreaming: _isStreaming,
  loading,
  sessionFailed,
  loadPhase = 'idle',
  loadTiming,
  messagesError,
  onRetryLoad,
  onToggleExpand,
}: ChatMessageListProps) {
  const isInitializing = loadPhase === 'http' || loadPhase === 'ws-subscribe'
  const isWsSubscribing = loadPhase === 'ws-subscribe'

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

  // ── 全屏 loading ──
  if ((loading || isInitializing) && blocks.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm gap-2">
        <Loader2 size={20} className="animate-spin" />
        <span>{LOADING_LABELS[loadPhase]}</span>
      </div>
    )
  }

  // ── 错误状态 ──
  if (messagesError && blocks.length === 0) {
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

  // ── 空状态 ──
  if (blocks.length === 0) {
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

  // ── WS 订阅中 + 已有消息 → 顶部细加载条 ──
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
      {messagesError && !isWsSubscribing && blocks.length > 0 && (
        <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 bg-destructive/10 border-b border-destructive/20">
          <div className="flex items-center gap-1.5 text-[11px] text-destructive">
            <AlertCircle size={12} />
            <span>{messagesError}</span>
          </div>
        </div>
      )}
      <Virtuoso
        className="flex-1"
        data={blocks}
        initialTopMostItemIndex={blocks.length - 1}
        computeItemKey={(_index, block) => block.id}
        itemContent={(_index, block) => (
          <div className="px-3 py-1">
            <BlockRenderer
              block={block}
              expanded={expandedBlocks.has(block.id)}
              onToggle={() => onToggleExpand(block.id)}
            />
          </div>
        )}
      />
    </div>
  )
}

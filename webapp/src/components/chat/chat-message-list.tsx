/**
 * Chat Message List — V4 flat block 模型
 *
 * 所有消息统一为 ContentBlock 列表，Virtuoso 直接渲染。
 * 不再有 Turn / TurnView 概念。
 */

import { AlertCircle, Loader2, MessageSquare, RefreshCw, Wifi } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import {
  ScrollToBottomButton,
  scrollBackToLatest,
  useBackToLatestThreshold,
} from '@/components/ui/scroll-to-bottom-button'
import type { LoadPhase, LoadTiming } from '@/pages/tasks/use-session-subscription'
import type { SessionRelayState } from '@/services/subscription-registry.js'
import type { ContentBlock } from '@/types/chat'
import { BlockRenderer } from './blocks/block-renderer'
import { TimelineEventRow } from './timeline-event-row'

interface ChatMessageListProps {
  blocks: ContentBlock[]
  expandedBlocks: Set<string>
  loading: boolean
  sessionFailed?: boolean
  loadPhase?: LoadPhase
  loadTiming?: LoadTiming
  messagesError?: string | null
  relayState?: SessionRelayState | null
  onRetryLoad?: () => void
  onToggleExpand: (blockId: string) => void
}

const LOADING_LABELS: Record<LoadPhase, string> = {
  idle: '加载中...',
  'ws-subscribe': '建立实时连接...',
  done: '加载中...',
}

export function ChatMessageList({
  blocks,
  expandedBlocks,
  loading,
  sessionFailed,
  loadPhase = 'idle',
  loadTiming,
  messagesError,
  relayState,
  onRetryLoad,
  onToggleExpand,
}: ChatMessageListProps) {
  const isInitializing = loadPhase === 'ws-subscribe'
  const isWsSubscribing = loadPhase === 'ws-subscribe'

  const [wsElapsedSec, setWsElapsedSec] = useState(0)
  const [atBottom, setAtBottom] = useState(true)
  const backToLatestThreshold = useBackToLatestThreshold()
  const virtuosoRef = useRef<VirtuosoHandle>(null)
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

  // ── 新建会话等待编程引擎启动（message store 尚未创建）──
  if (relayState?.kind === 'starting' && blocks.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm gap-2 px-6">
        <Loader2 size={20} className="animate-spin" />
        <div className="text-center">
          <p className="text-base font-medium text-foreground/60">编程引擎启动中</p>
          <p className="text-xs text-muted-foreground mt-1">启动完成后会自动显示对话</p>
        </div>
        {onRetryLoad && (
          <button
            type="button"
            onClick={onRetryLoad}
            className="inline-flex items-center gap-1 text-xs text-primary hover:text-primary/80 active:scale-95 transition-all"
          >
            <RefreshCw size={12} />
            重试
          </button>
        )}
      </div>
    )
  }

  // ── relay 不可用 ──
  if (relayState?.kind === 'unavailable' && blocks.length === 0) {
    const title =
      relayState.reason === 'store-not-found'
        ? '本地消息记录已不存在'
        : relayState.reason === 'computer-offline'
          ? '电脑离线，暂时无法读取消息'
          : relayState.reason === 'computer-deleted'
            ? '电脑已删除，消息不可用'
            : '实时消息订阅失败'
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-center px-6 gap-4">
        <AlertCircle size={40} className="text-destructive/70" />
        <div>
          <p className="text-base font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-[260px]">
            {relayState.diagnostic}
          </p>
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
            <p className="text-base font-medium text-foreground">对话已失效</p>
            <p className="text-xs text-muted-foreground mt-1">
              智能体启动失败或 SDK 已退出，请重新分配智能体
            </p>
          </div>
        </div>
      )
    }
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground text-sm gap-4 px-6">
        <MessageSquare size={40} className="text-muted/50" />
        <div className="text-center">
          <p className="text-base font-medium text-foreground/40 mb-1">暂无消息</p>
          <p className="text-xs text-muted-foreground">等待对话产生消息</p>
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
      {relayState?.kind === 'interrupted' && (
        <div className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-amber-500/10 border-b border-amber-500/20 text-[11px] text-amber-700 dark:text-amber-300">
          <Wifi size={12} />
          <span>实时消息连接已中断，正在恢复</span>
        </div>
      )}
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
      {/* 虚拟列表只渲染可见项：验收 live 事件时不要用 body.innerText 判断到达，
          先滚动到底或看 WS 帧，否则会把「未渲染」误判成「未到达」。 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <Virtuoso
          ref={virtuosoRef}
          className="flex-1"
          data={blocks}
          initialTopMostItemIndex={blocks.length - 1}
          computeItemKey={(_index, block) => block.id}
          atBottomStateChange={setAtBottom}
          atBottomThreshold={backToLatestThreshold}
          itemContent={(_index, block) => (
            <TimelineEventRow block={block}>
              <BlockRenderer
                block={block}
                expanded={expandedBlocks.has(block.id)}
                onToggle={() => onToggleExpand(block.id)}
              />
            </TimelineEventRow>
          )}
        />
        <ScrollToBottomButton
          visible={!atBottom && blocks.length > 0}
          onClick={() => scrollBackToLatest(virtuosoRef.current)}
        />
      </div>
    </div>
  )
}

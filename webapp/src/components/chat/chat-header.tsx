/**
 * Chat Header — 顶部导航
 *
 * 统一布局（移动端 + 桌面端）：
 *   - 返回按钮（左）
 *   - 信息区域（中左，可点击 → SessionInfoSheet）
 *     - 主标题：Agent 显示名称 + agentId + 上下文环形指示器
 *     - 副标题：branch · providerId
 *   - 历史入口按钮（右 → SessionHistorySheet）
 */
import { ArrowLeft, Clock, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-api'
import type { AgentConfig } from '@/services/agent-store'
import { ContextRingIndicator } from './context-ring-indicator'

interface ChatHeaderProps {
  agent?: AgentConfig
  agentId: number
  sessionId?: number
  customTitle?: string
  contextUsage: { used: number; total: number } | null
  gitInfo?: Extract<GitStatusResult, { status: 'git' }>
  onBack: () => void
  onOpenSessionInfo: () => void
  onOpenHistory: () => void
  historyLoading: boolean
}

export function ChatHeader({
  agent,
  agentId,
  contextUsage,
  gitInfo,
  onBack,
  onOpenSessionInfo,
  onOpenHistory,
  historyLoading,
}: ChatHeaderProps) {
  const displayName = agent?.name ?? `已删除 Agent #${agentId}`

  const subtitleParts: string[] = []
  if (gitInfo) subtitleParts.push(getGitBranchLabel(gitInfo.branch))
  if (agent?.providerId) subtitleParts.push(`#${agent.providerId}`)
  const subtitle = subtitleParts.join(' · ')

  return (
    <header className="shrink-0 bg-background border-b border-border">
      <div className="flex items-center px-3 py-2.5 md:px-4 md:py-3 gap-1">
        {/* Back button */}
        <Button variant="ghost" size="icon" onClick={onBack}>
          <ArrowLeft size={20} />
        </Button>

        {/* Info area (centered as a whole, clickable) */}
        <button
          type="button"
          onClick={onOpenSessionInfo}
          className="flex-1 min-w-0 text-center active:opacity-70 transition-opacity"
        >
          <div className="flex items-center justify-center gap-1.5">
            <span className="font-semibold text-[17px] text-foreground truncate">
              {displayName}
            </span>
            <span className="text-xs text-muted-foreground truncate">(#${agentId})</span>
            <ContextRingIndicator contextUsage={contextUsage} />
          </div>
          {subtitle && (
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {subtitle}
              {gitInfo && (
                <span
                  className={`inline-block ml-1.5 w-1.5 h-1.5 rounded-full align-middle ${
                    gitInfo.isClean ? 'bg-green-500' : 'bg-yellow-500'
                  }`}
                />
              )}
            </p>
          )}
        </button>

        {/* History button */}
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={onOpenHistory}
          disabled={historyLoading}
          title="历史会话"
        >
          {historyLoading ? <Loader2 size={16} className="animate-spin" /> : <Clock size={16} />}
        </Button>
      </div>
    </header>
  )
}

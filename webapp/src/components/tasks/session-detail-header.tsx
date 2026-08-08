/**
 * SessionDetailHeader — 会话详情页标题区域
 *
 * 两行标题，水平居中：
 *   第一行：Agent 状态徽章 + Git 分支 + 上下文环形指示器
 *   第二行：任务标题（灰色小字）
 *
 * 复用 AgentStateBadge 组件显示 Agent 状态
 * 点击标题区域弹出 SessionInfoSheet
 */
import { ArrowLeft } from 'lucide-react'
import { useNavigate } from 'react-router'
import { AgentStateBadge } from '@/components/agent-state-badge'
import { ContextRingIndicator } from '@/components/chat/context-ring-indicator'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-rest'
import { cn } from '@/lib/utils'
import type { AgentState } from '@/utils/agent-state'

interface SessionDetailHeaderProps {
  agentId: string
  sessionStatus: AgentState
  taskTitle?: string
  gitInfo?: Extract<GitStatusResult, { status: 'git' }> | null
  contextUsage: { used: number; total: number } | null
  onClick?: () => void
}

export function SessionDetailHeader({
  agentId,
  sessionStatus,
  taskTitle,
  gitInfo,
  contextUsage,
  onClick,
}: SessionDetailHeaderProps) {
  const navigate = useNavigate()

  return (
    <div className="shrink-0 bg-white border-b border-slate-100 w-full">
      <div className="px-4 pt-2 pb-1.5">
        <div className="flex items-center">
          {/* 返回按钮 */}
          <button
            type="button"
            className="w-12 h-8 flex items-center pl-1 hover:bg-slate-100 active:scale-95 transition-all shrink-0"
            onClick={() => navigate(-1)}
          >
            <ArrowLeft size={20} className="text-foreground" />
          </button>

          {/* 标题区域（水平居中，点击弹出 sheet） */}
          <div
            className="flex-1 min-w-0 text-center active:opacity-70 transition-opacity cursor-pointer"
            onClick={onClick}
          >
            {/* 第一行：Agent 状态徽章 + Git 分支 + 上下文环形指示器 */}
            <div className="flex items-center justify-center gap-2 min-w-0">
              <AgentStateBadge state={sessionStatus} name={agentId} size="md" />
              {gitInfo && (
                <span
                  className={cn(
                    'text-[13px] font-medium truncate min-w-0',
                    gitInfo.isClean ? 'text-green-600' : 'text-yellow-600',
                  )}
                >
                  {getGitBranchLabel(gitInfo.branch)}
                </span>
              )}
              <ContextRingIndicator contextUsage={contextUsage} className="ml-1" size={16} />
            </div>

            {/* 第二行：任务标题（灰色小字） */}
            {taskTitle && (
              <p className="text-[13px] text-slate-500 truncate mt-1 max-w-[280px] mx-auto">
                {taskTitle}
              </p>
            )}
          </div>

          {/* 右侧占位，保持对称 */}
          <div className="w-12 shrink-0" />
        </div>
      </div>
    </div>
  )
}

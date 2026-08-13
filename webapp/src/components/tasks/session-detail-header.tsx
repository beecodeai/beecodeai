import { ArrowLeft } from 'lucide-react'
import { useNavigate } from 'react-router'
import { ContextRingIndicator } from '@/components/chat/context-ring-indicator'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-rest'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { formatSessionLastKnownStatus } from '@/services/session-presentation'

interface SessionDetailHeaderProps {
  agentId: string
  desiredState: SessionDesiredState
  desiredReason: SessionDesiredReason
  lastStatus: SessionLastStatus
  lastStatusAt: number | null
  taskTitle?: string
  computerId: string
  reachability: ComputerReachability
  gitInfo?: Extract<GitStatusResult, { status: 'git' }> | null
  contextUsage: { used: number; total: number } | null
  onClick?: () => void
}

export function SessionDetailHeader({
  agentId,
  desiredState,
  desiredReason,
  lastStatus,
  lastStatusAt,
  taskTitle,
  computerId,
  reachability,
  gitInfo,
  contextUsage,
  onClick,
}: SessionDetailHeaderProps) {
  const navigate = useNavigate()
  return (
    <div className="shrink-0 bg-white border-b border-slate-100 w-full">
      <div className="px-4 pt-2 pb-1.5 flex items-center">
        <button
          type="button"
          className="w-12 h-8 flex items-center pl-1"
          onClick={() => navigate(-1)}
        >
          <ArrowLeft size={20} />
        </button>
        <button type="button" className="flex-1 min-w-0 text-center" onClick={onClick}>
          <div className="flex items-center justify-center gap-2 min-w-0">
            <span className="text-[13px] font-medium">{agentId}</span>
            <span className="text-[12px] text-slate-600">
              目标：{desiredState === 'active' ? '运行' : '结束'}
              {desiredReason ? ` · ${desiredReason}` : ''}
            </span>
            {gitInfo && (
              <span
                className={cn(
                  'text-[13px] truncate',
                  gitInfo.isClean ? 'text-green-600' : 'text-yellow-600',
                )}
              >
                {getGitBranchLabel(gitInfo.branch)}
              </span>
            )}
            <ContextRingIndicator contextUsage={contextUsage} size={16} />
          </div>
          <p className="text-[12px] text-slate-500 truncate mt-1">
            {formatSessionLastKnownStatus(lastStatus, lastStatusAt)}
          </p>
          <p className="text-[12px] text-slate-400 truncate">
            Computer：{computerId} · 可达性：{reachability}
          </p>
          {taskTitle && <p className="text-[12px] text-slate-400 truncate">{taskTitle}</p>}
        </button>
        <div className="w-12" />
      </div>
    </div>
  )
}

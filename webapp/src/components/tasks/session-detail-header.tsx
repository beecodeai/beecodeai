import { ArrowLeft } from 'lucide-react'
import { useNavigate } from 'react-router'
import { ContextRingIndicator } from '@/components/chat/context-ring-indicator'
import { SessionStateIndicator } from '@/components/session-state-indicator'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-api'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { deriveSessionPresentation } from '@/services/session-presentation'

interface SessionDetailHeaderProps {
  agentId?: number
  agentName?: string
  desiredState: SessionDesiredState
  desiredReason: SessionDesiredReason
  lastStatus: SessionLastStatus
  lastStatusAt: number | null
  taskTitle?: string
  computerId?: number
  reachability: ComputerReachability
  gitInfo?: Extract<GitStatusResult, { status: 'git' }> | null
  contextUsage: { used: number; total: number } | null
  onClick?: () => void
}

export function SessionDetailHeader({
  agentName,
  desiredState,
  desiredReason,
  lastStatus,
  lastStatusAt,
  taskTitle,
  reachability,
  gitInfo,
  contextUsage,
  onClick,
}: SessionDetailHeaderProps) {
  const navigate = useNavigate()
  const presentation = deriveSessionPresentation({
    desiredState,
    desiredReason,
    lastStatus,
    lastStatusAt,
    reachability,
  })

  return (
    <div className="shrink-0 bg-white border-b border-slate-100 w-full">
      <div className="px-4 pt-2 pb-1.5 flex items-center">
        <button
          type="button"
          aria-label="返回"
          className="w-12 h-8 flex items-center pl-1"
          onClick={() => navigate(-1)}
        >
          <ArrowLeft size={20} />
        </button>
        <button type="button" className="flex-1 min-w-0 text-center" onClick={onClick}>
          <div className="flex min-w-0 items-center justify-center gap-2">
            <SessionStateIndicator
              state={presentation.state}
              name={agentName ?? '已删除 Agent'}
              size="md"
              detail={presentation.detail}
              reachability={presentation.reachability}
            />
            {gitInfo && (
              <span
                className={cn(
                  'shrink-0 max-w-[52px] truncate text-[13px]',
                  gitInfo.isClean ? 'text-green-600' : 'text-yellow-600',
                )}
              >
                {getGitBranchLabel(gitInfo.branch)}
              </span>
            )}
            <ContextRingIndicator contextUsage={contextUsage} size={16} />
          </div>
          {taskTitle && <p className="text-[12px] text-slate-400 truncate mt-1">{taskTitle}</p>}
        </button>
        <div className="w-12" />
      </div>
    </div>
  )
}

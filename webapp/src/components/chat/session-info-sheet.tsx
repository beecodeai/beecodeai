/**
 * Session Info Sheet — 会话详情 Bottom Sheet
 *
 * - 基本信息：任务标题、任务引用、Agent 名称、任务状态、Session 状态、模型、工作目录
 * - GitStatusSection: 分支、状态、未提交文件
 * - ContextUsageSection: Token 用量进度条
 */

import {
  ContextUsageSection,
  GitStatusSection,
  type ResourceFact,
  ResourceFactSection,
  type WorkdirFact,
  WorkdirFactSection,
} from '@/components/chat/session-info-fact-sections'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { formatTaskReference } from '@/lib/display-labels'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import type { ComputerReachability } from '@/services/session-lifecycle'
import {
  formatSessionLastKnownStatus,
  type SessionPresentationState,
} from '@/services/session-presentation'

export type { ResourceFact, WorkdirFact } from '@/components/chat/session-info-fact-sections'

interface SessionInfoSheetProps {
  open: boolean
  onClose: () => void
  sessionId?: number
  taskTitle?: string
  taskId?: number
  repoName?: string | null
  agentId?: number
  agentName?: string
  taskStatus?: 'open' | 'closed'
  desiredState?: SessionDesiredState
  desiredReason?: SessionDesiredReason
  lastStatus?: SessionLastStatus
  lastStatusAt?: number | null
  presentationState?: SessionPresentationState
  computerName?: string
  computerId?: number
  reachability?: ComputerReachability
  model?: string
  workdirFact?: WorkdirFact
  resourceFact?: ResourceFact
  onRetryWorkdir?: () => void
  onRetryResource?: () => void
  contextUsage: { used: number; total: number } | null
  contextUsageMessage?: string | null
  gitInfo?: Extract<GitStatusResult, { status: 'git' }> | null
  gitStatusMessage?: string | null
}

export function SessionInfoSheet({
  open,
  onClose,
  taskTitle,
  taskId,
  repoName,
  agentId,
  agentName,
  taskStatus,
  desiredState,
  desiredReason,
  lastStatus,
  lastStatusAt,
  presentationState,
  computerName,
  computerId,
  reachability,
  model,
  workdirFact,
  resourceFact,
  onRetryWorkdir,
  onRetryResource,
  contextUsage,
  contextUsageMessage,
  gitInfo,
  gitStatusMessage,
}: SessionInfoSheetProps) {
  return (
    <Drawer
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose()
      }}
    >
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle className="text-center">会话详情</DrawerTitle>
          <DrawerDescription className="sr-only">
            当前 Session 的中心状态和运行事实
          </DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 pb-6">
          {/* Basic Info */}
          <div className="divide-y divide-border">
            {taskTitle && <InfoRow label="任务标题" value={taskTitle} multiline />}
            {taskId && <InfoRow label="任务" value={formatTaskReference(taskId, repoName)} />}
            {agentId && <InfoRow label="Agent" value={agentName ?? '已删除 Agent'} />}
            {taskStatus && <InfoRow label="任务状态" value={taskStatus} />}
            {desiredState && <InfoRow label="期望状态" value={desiredState} />}
            {desiredReason && <InfoRow label="期望原因" value={desiredReason} />}
            {lastStatus !== undefined && (
              <InfoRow
                label="最后观测"
                value={formatSessionLastKnownStatus(lastStatus, lastStatusAt ?? null)}
              />
            )}
            {presentationState && <InfoRow label="展示状态" value={presentationState} />}
            {computerId && <InfoRow label="Computer" value={computerName ?? '未知 Computer'} />}
            {reachability && <InfoRow label="可达性" value={reachability} />}
            {model && <InfoRow label="模型" value={model} />}
          </div>

          <ResourceFactSection fact={resourceFact} onRetry={onRetryResource} />
          <ContextUsageSection usage={contextUsage} message={contextUsageMessage} />
          <WorkdirFactSection fact={workdirFact} onRetry={onRetryWorkdir} />
          <GitStatusSection info={gitInfo} message={gitStatusMessage} />
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function InfoRow({
  label,
  value,
  multiline = false,
}: {
  label: string
  value: string
  multiline?: boolean
}) {
  return (
    <div className="flex items-start justify-between px-4 py-3 gap-4">
      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">{label}</span>
      {multiline ? (
        <span className="text-sm text-foreground text-right break-all">{value}</span>
      ) : (
        <span className="text-sm text-foreground truncate text-right" title={value}>
          {value}
        </span>
      )}
    </div>
  )
}

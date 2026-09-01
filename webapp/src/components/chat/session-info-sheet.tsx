/**
 * Session Info Sheet — 会话详情 Bottom Sheet
 *
 * - 基本信息：任务标题、任务引用、Agent 名称、任务状态、Session 状态、模型、工作目录
 * - GitStatusSection: 分支、状态、未提交文件
 * - ContextUsageSection: Token 用量进度条
 */

import { Check, Copy } from 'lucide-react'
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
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReference } from '@/lib/display-labels'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { formatSessionLastKnownStatus } from '@/services/session-presentation'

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
  sessionId,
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
  const { copy, copied } = useClipboard()
  const sessionReference =
    sessionId && taskId && agentId && computerId
      ? formatSessionReference({
          sessionId,
          taskId,
          taskTitle,
          repoName,
          agentId,
          agentName,
          computerId,
          computerName,
        })
      : null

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
          {sessionReference && (
            <div className="flex justify-end border-b border-border px-4 pb-2">
              <button
                type="button"
                onClick={() => copy(sessionReference)}
                className="inline-flex items-center gap-1 text-xs text-primary hover:text-primary/80 active:scale-95 transition-all"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? '已复制' : '复制会话引用'}
              </button>
            </div>
          )}

          {/* Basic Info */}
          <div className="divide-y divide-border">
            {taskTitle && <InfoRow label="任务标题" value={taskTitle} multiline />}
            {taskId && <InfoRow label="任务" value={formatTaskReference(taskId, repoName)} />}
            {sessionId && <InfoRow label="Session ID" value={String(sessionId)} />}
            {agentId && (
              <InfoRow label="Agent" value={formatIdentity(agentName ?? '已删除 Agent', agentId)} />
            )}
            {taskStatus && <InfoRow label="任务状态" value={taskStatus} />}
            {desiredState && <InfoRow label="期望状态" value={desiredState} />}
            {desiredReason && <InfoRow label="期望原因" value={desiredReason} />}
            {lastStatus !== undefined && (
              <InfoRow
                label="最后观测"
                value={formatSessionLastKnownStatus(lastStatus, lastStatusAt ?? null)}
              />
            )}
            {computerId && (
              <InfoRow
                label="Computer"
                value={formatIdentity(computerName ?? '未知 Computer', computerId)}
              />
            )}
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

function formatSessionReference({
  sessionId,
  taskId,
  taskTitle,
  repoName,
  agentId,
  agentName,
  computerId,
  computerName,
}: {
  sessionId: number
  taskId: number
  taskTitle?: string
  repoName?: string | null
  agentId: number
  agentName?: string
  computerId: number
  computerName?: string
}): string {
  const taskLabel = taskTitle?.trim() || '未知任务'
  return [
    `任务：[${taskLabel}](mention://task/${taskId})（${formatTaskReference(taskId, repoName)}）`,
    `Session ID：${sessionId}`,
    `Agent：${formatIdentity(agentName ?? '已删除 Agent', agentId)}`,
    `Computer：${formatIdentity(computerName ?? '未知 Computer', computerId)}`,
  ].join('\n')
}

function formatIdentity(name: string, id: number): string {
  return `${name}（ID：${id}）`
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

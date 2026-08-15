/**
 * Session Info Sheet — 会话详情 Bottom Sheet
 *
 * - 基本信息：任务标题、任务ID、Agent ID、任务状态、Session 状态、模型、工作目录
 * - GitStatusSection: 分支、状态、未提交文件
 * - ContextUsageSection: Token 用量进度条
 */

import { Check, Copy, GitBranch } from 'lucide-react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-rest'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { formatSessionLastKnownStatus } from '@/services/session-presentation'
import type { AgentState } from '@/utils/agent-state'

interface SessionInfoSheetProps {
  open: boolean
  onClose: () => void
  sessionId?: string
  taskTitle?: string
  taskId?: string
  agentId?: string
  taskStatus?: 'open' | 'closed'
  desiredState?: SessionDesiredState
  desiredReason?: SessionDesiredReason
  lastStatus?: SessionLastStatus
  lastStatusAt?: number | null
  presentationState?: AgentState
  computerName?: string
  computerId?: string
  reachability?: ComputerReachability
  model?: string
  workdir?: string
  contextUsage: { used: number; total: number } | null
  contextUsageMessage?: string | null
  gitInfo?: Extract<GitStatusResult, { status: 'git' }> | null
  gitStatusMessage?: string | null
  memoryUsage?: { rss_bytes: number; process_count: number } | null
}

export function SessionInfoSheet({
  open,
  onClose,
  taskTitle,
  taskId,
  agentId,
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
  workdir,
  contextUsage,
  contextUsageMessage,
  gitInfo,
  gitStatusMessage,
  memoryUsage,
}: SessionInfoSheetProps) {
  const { copy, copied } = useClipboard()
  const gitChangesText = gitInfo?.changes
    .map(
      (change) => `${change.code} ${change.oldPath ? `${change.oldPath} -> ` : ''}${change.path}`,
    )
    .join('\n')

  const handleCopyWorkdir = () => {
    if (!workdir) return
    copy(workdir)
  }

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
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 pb-6">
          {/* Basic Info */}
          <div className="divide-y divide-border">
            {taskTitle && <InfoRow label="任务标题" value={taskTitle} multiline />}
            {taskId && <InfoRow label="任务 ID" value={taskId} />}
            {agentId && <InfoRow label="Agent ID" value={agentId} />}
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
            {computerId && (
              <InfoRow
                label="Computer"
                value={`${computerName ?? '未知 Computer'}（${computerId}）`}
              />
            )}
            {reachability && <InfoRow label="可达性" value={reachability} />}
            {model && <InfoRow label="模型" value={model} />}
          </div>

          {/* Memory Usage */}
          {memoryUsage && memoryUsage.rss_bytes > 0 && (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-sm font-medium text-foreground">内存占用</span>
                <span className="text-xs text-muted-foreground">
                  {memoryUsage.rss_bytes >= 1024 * 1024 * 1024
                    ? `${(memoryUsage.rss_bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
                    : `${Math.round(memoryUsage.rss_bytes / (1024 * 1024))} MB`}
                  {memoryUsage.process_count > 0 && ` · ${memoryUsage.process_count} 个子进程`}
                </span>
              </div>
            </div>
          )}

          {/* Context Usage */}
          {contextUsage && contextUsage.total > 0 ? (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-sm font-medium text-foreground">上下文用量</span>
                <span className="text-xs text-muted-foreground">
                  {Math.round(contextUsage.used / 1000)}k/{Math.round(contextUsage.total / 1000)}k
                </span>
              </div>
              <div className="h-2 bg-muted rounded-full overflow-hidden">
                <div
                  className={cn(
                    'h-full rounded-full transition-all',
                    contextUsage.used / contextUsage.total > 0.8
                      ? 'bg-destructive'
                      : contextUsage.used / contextUsage.total > 0.5
                        ? 'bg-yellow-500'
                        : 'bg-primary',
                  )}
                  style={{
                    width: `${Math.min(100, (contextUsage.used / contextUsage.total) * 100)}%`,
                  }}
                />
              </div>
            </div>
          ) : contextUsageMessage ? (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <span className="text-sm font-medium text-foreground">上下文用量</span>
              <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                {contextUsageMessage}
              </p>
            </div>
          ) : null}

          {/* Workdir */}
          {workdir && (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs text-muted-foreground">工作目录</span>
                <button
                  type="button"
                  onClick={handleCopyWorkdir}
                  className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 active:scale-95 transition-all"
                >
                  {copied ? (
                    <>
                      <Check size={12} />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy size={12} />
                      复制
                    </>
                  )}
                </button>
              </div>
              <p className="text-sm text-foreground font-mono break-all">{workdir}</p>
            </div>
          )}

          {/* Git Status */}
          {gitStatusMessage && (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <p className="text-xs text-muted-foreground">Git 状态读取失败：{gitStatusMessage}</p>
            </div>
          )}
          {gitInfo && (
            <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
              <div className="flex items-center gap-2 mb-1">
                <GitBranch size={14} className="text-muted-foreground" />
                <span
                  className={cn(
                    'text-sm font-medium',
                    gitInfo.isClean ? 'text-green-600' : 'text-yellow-600',
                  )}
                >
                  {getGitBranchLabel(gitInfo.branch)}
                </span>
              </div>
              {gitChangesText ? (
                <pre className="mt-2 text-xs text-muted-foreground whitespace-pre overflow-x-auto font-mono leading-relaxed">
                  {gitChangesText}
                </pre>
              ) : (
                <p className="text-xs text-muted-foreground">工作目录干净</p>
              )}
            </div>
          )}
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

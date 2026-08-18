/**
 * Session Info Sheet — 会话详情 Bottom Sheet
 *
 * - 基本信息：任务标题、任务引用、Agent 名称、任务状态、Session 状态、模型、工作目录
 * - GitStatusSection: 分支、状态、未提交文件
 * - ContextUsageSection: Token 用量进度条
 */

import { Check, Copy, GitBranch } from 'lucide-react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReference } from '@/lib/display-labels'
import { type GitStatusResult, getGitBranchLabel } from '@/lib/schemas/agents-api'
import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions'
import { cn } from '@/lib/utils'
import type { ComputerReachability } from '@/services/session-lifecycle'
import { formatSessionLastKnownStatus } from '@/services/session-presentation'
import type { AgentState } from '@/utils/agent-state'

export type WorkdirFact =
  | { status: 'loading' }
  | { status: 'available'; value: string }
  | { status: 'unavailable'; reason: 'not_running' | 'preparing' | 'ended' | 'failed' }
  | { status: 'offline' | 'deleted' | 'error'; message: string }

export type ResourceFact =
  | { status: 'loading' }
  | { status: 'available'; currentBytes: number; processCount: number }
  | { status: 'empty' }
  | { status: 'offline' | 'deleted' | 'error'; message: string }
  | {
      status: 'stale'
      currentBytes: number
      processCount: number
      fetchedAt: number
      message: string
    }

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
  presentationState?: AgentState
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
  const { copy, copied } = useClipboard()
  const gitChangesText = gitInfo?.changes
    .map(
      (change) => `${change.code} ${change.oldPath ? `${change.oldPath} -> ` : ''}${change.path}`,
    )
    .join('\n')

  const handleCopyWorkdir = () => {
    if (workdirFact?.status !== 'available') return
    copy(workdirFact.value)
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

          {resourceFact && (
            <FactSection title="内存与进程">
              {resourceFact.status === 'loading' && <FactMessage>正在加载资源…</FactMessage>}
              {resourceFact.status === 'available' && (
                <FactMessage>
                  {formatResource(resourceFact.currentBytes, resourceFact.processCount)}
                </FactMessage>
              )}
              {resourceFact.status === 'empty' && <FactMessage>无当前活跃资源记录</FactMessage>}
              {resourceFact.status === 'stale' && (
                <>
                  <FactMessage>
                    上次数据（{new Date(resourceFact.fetchedAt).toLocaleString()}）：
                    {formatResource(resourceFact.currentBytes, resourceFact.processCount)}
                  </FactMessage>
                  <FactMessage>{resourceFact.message}</FactMessage>
                </>
              )}
              {(resourceFact.status === 'offline' ||
                resourceFact.status === 'deleted' ||
                resourceFact.status === 'error') && (
                <FactMessage>{resourceFact.message}</FactMessage>
              )}
              {(resourceFact.status === 'empty' ||
                resourceFact.status === 'offline' ||
                resourceFact.status === 'deleted' ||
                resourceFact.status === 'error' ||
                resourceFact.status === 'stale') &&
                onRetryResource && <RetryButton onClick={onRetryResource} />}
            </FactSection>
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

          {workdirFact && (
            <FactSection title="工作目录">
              {workdirFact.status === 'loading' && <FactMessage>正在加载工作目录…</FactMessage>}
              {workdirFact.status === 'unavailable' && (
                <FactMessage>{workdirUnavailableMessage(workdirFact.reason)}</FactMessage>
              )}
              {(workdirFact.status === 'offline' ||
                workdirFact.status === 'deleted' ||
                workdirFact.status === 'error') && <FactMessage>{workdirFact.message}</FactMessage>}
              {workdirFact.status === 'available' && (
                <>
                  <div className="flex justify-end mb-1">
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
                  <p className="text-sm text-foreground font-mono break-all whitespace-pre-wrap">
                    {workdirFact.value}
                  </p>
                </>
              )}
              {(workdirFact.status === 'unavailable' ||
                workdirFact.status === 'offline' ||
                workdirFact.status === 'deleted' ||
                workdirFact.status === 'error') &&
                onRetryWorkdir && <RetryButton onClick={onRetryWorkdir} />}
            </FactSection>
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

function FactSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-4 px-4 py-3 bg-muted/30 rounded-lg">
      <div className="text-sm font-medium text-foreground mb-1">{title}</div>
      {children}
    </div>
  )
}

function FactMessage({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-muted-foreground leading-relaxed">{children}</p>
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={onClick}>
      重试
    </Button>
  )
}

function workdirUnavailableMessage(
  reason: Extract<WorkdirFact, { status: 'unavailable' }>['reason'],
) {
  if (reason === 'preparing') return 'Runtime 正在准备，暂无工作目录'
  if (reason === 'ended') return '当前 Runtime 已结束，工作目录不可用'
  if (reason === 'failed') return 'Runtime 启动或运行失败，工作目录不可用'
  return '无当前运行中的 Runtime，工作目录不可用'
}

function formatResource(bytes: number, processCount: number): string {
  let memory: string
  if (bytes === 0) memory = '0 B'
  else if (bytes >= 1024 * 1024 * 1024) memory = `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  else memory = `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${memory} · ${processCount} 个进程`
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

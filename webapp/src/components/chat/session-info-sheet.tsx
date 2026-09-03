import { Check, Copy } from 'lucide-react'
import {
  ContextUsageSection,
  GitStatusSection,
  LabeledValue,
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
import type { SessionDesiredState, SessionLastStatus } from '@/lib/schemas/sessions'
import type { SessionRuntimeInfoResponse } from '@/lib/sdk/modules/session'
import type { ComputerReachability } from '@/services/session-lifecycle'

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
  desiredState?: SessionDesiredState
  lastStatus?: SessionLastStatus
  computerName?: string
  computerId?: number
  reachability?: ComputerReachability
  runtimeInfo?: SessionRuntimeInfoResponse | null
  runtimeInfoMessage?: string | null
  workdirFact?: WorkdirFact
  resourceFact?: ResourceFact
  onRetryWorkdir?: () => void
  onRetryResource?: () => void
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
  desiredState,
  lastStatus,
  computerName,
  computerId,
  reachability,
  runtimeInfo,
  runtimeInfoMessage,
  workdirFact,
  resourceFact,
  onRetryWorkdir,
  onRetryResource,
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
  const context = runtimeInfo?.context.status === 'available' ? runtimeInfo.context.value : null

  return (
    <Drawer open={open} onOpenChange={(value) => !value && onClose()}>
      <DrawerContent>
        <DrawerHeader className="pb-3 text-left">
          <DrawerTitle>{taskTitle ?? '会话详情'}</DrawerTitle>
          <DrawerDescription className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs">
            <span>{computerName ?? '未知电脑'}</span>
            <span>·</span>
            <span>{agentName ?? '已删除 Agent'}</span>
            {sessionId && (
              <>
                <span>·</span>
                <span>Session {sessionId}</span>
              </>
            )}
          </DrawerDescription>
          {sessionReference && (
            <button
              type="button"
              onClick={() => copy(sessionReference)}
              className="mt-2 inline-flex items-center gap-1 self-start text-xs text-primary"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? '已复制' : '复制会话引用'}
            </button>
          )}
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto pb-6">
          <div className="grid grid-cols-3 gap-3 border-t border-border px-4 py-4">
            <LabeledValue label="电脑状态" value={formatReachability(reachability)} />
            <LabeledValue label="期望状态" value={formatDesiredState(desiredState)} />
            <LabeledValue label="观测状态" value={formatLastStatus(lastStatus)} />
          </div>

          <div className="grid grid-cols-3 gap-3 border-t border-border px-4 py-4">
            <LabeledValue label="Runtime" value={runtimeInfo?.runtime ?? '暂无'} />
            <LabeledValue label="实际模型" value={factValue(runtimeInfo?.model)} />
            <LabeledValue label="实际推理强度" value={factValue(runtimeInfo?.reasoningEffort)} />
            {!runtimeInfo && runtimeInfoMessage && (
              <p className="col-span-3 text-xs text-muted-foreground">{runtimeInfoMessage}</p>
            )}
          </div>

          <ContextUsageSection
            usage={
              context
                ? {
                    used: context.tokensUsed,
                    total: context.contextWindow,
                    left: context.tokensLeft,
                    percent: context.usagePercent,
                  }
                : null
            }
            message={
              runtimeInfo?.context.status === 'unavailable'
                ? runtimeInfo.context.message
                : runtimeInfoMessage
            }
          />
          <ResourceFactSection fact={resourceFact} onRetry={onRetryResource} />
          <WorkdirFactSection fact={workdirFact} onRetry={onRetryWorkdir} />
          <GitStatusSection info={gitInfo} message={gitStatusMessage} />
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function factValue(fact: SessionRuntimeInfoResponse['model'] | undefined): string {
  return fact?.status === 'available' ? fact.value : '暂无'
}

function formatReachability(value: ComputerReachability | undefined): string {
  if (value === 'online') return '在线'
  if (value === 'offline') return '离线'
  if (value === 'deleted') return '已删除'
  return '未知'
}

function formatDesiredState(value: SessionDesiredState | undefined): string {
  if (value === 'active') return '保持运行'
  if (value === 'ended') return '结束'
  return '暂无'
}

function formatLastStatus(value: SessionLastStatus | undefined): string {
  if (value === 'not_running') return '未运行'
  if (value === 'preparing') return '准备中'
  if (value === 'idle') return '空闲'
  if (value === 'turn_running') return '执行中'
  if (value === 'turn_error') return '上一轮失败'
  if (value === 'ended') return '已结束'
  if (value === 'failed') return '故障'
  return '暂无'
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

import type { ReactNode } from 'react'
import { CircleAlert, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import type { PullRequestSnapshot } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { canonicalLinkUrl } from './pull-request-detail-utils'

export type PullRequestAction =
  | 'merge'
  | 'update'
  | 'fix_ci'
  | 'resolve_conflict'
  | 'handle'
  | 'investigate'

export interface PullRequestActions {
  merge: boolean
  agent: Exclude<PullRequestAction, 'merge'> | null
}

export function getPullRequestAction(snapshot: PullRequestSnapshot): PullRequestActions {
  if (snapshot.state !== 'open' || snapshot.mergeState === 'terminal') {
    return { merge: false, agent: null }
  }
  const actionable = snapshot.mergeConditions.filter((condition) => condition.level !== 'success')
  const agent =
    actionable.find((condition) => condition.action)?.action ??
    (actionable.length > 0 ? 'investigate' : null)
  return { merge: snapshot.mergeable, agent }
}

export function buildPullRequestAgentPrompt(
  _action: Exclude<PullRequestAction, 'merge'>,
  link: PullRequestLink,
  snapshot: PullRequestSnapshot,
  executorAgentId: number,
  executorAgentName: string,
): string {
  const mention = `[@${executorAgentName}](mention://agent/${executorAgentId})`
  const details = snapshot.mergeConditions
    .filter((condition) => condition.level !== 'success')
    .map((condition) => condition.text)
    .join('；')
  const fallback = '平台未提供具体问题说明，请排查当前阻塞原因'
  return `${mention} 请处理 ${canonicalLinkUrl(link)}：${details || fallback}。请定位原因、完成处理并更新 PR/MR。`
}

export function ActionPanel({
  mergeAction,
  agentAction,
  kind,
  warningMerge,
  mergeDisabled,
  executorAgentId,
  merging,
  agentSubmitting,
  onMerge,
  onAgentAction,
  computerSlot,
}: {
  mergeAction: boolean
  agentAction: Exclude<PullRequestAction, 'merge'> | null
  kind: 'PR' | 'MR'
  warningMerge: boolean
  mergeDisabled: boolean
  executorAgentId: number | null
  merging: boolean
  agentSubmitting: boolean
  onMerge: () => void
  onAgentAction: (action: Exclude<PullRequestAction, 'merge'>) => void
  computerSlot?: ReactNode
}) {
  if (!mergeAction && !agentAction && !computerSlot) return null
  const labels: Record<Exclude<PullRequestAction, 'merge'>, string> = {
    update: `让 Agent 更新 ${kind}`,
    fix_ci: '让 Agent 修复 CI',
    resolve_conflict: '让 Agent 解决冲突',
    handle: '让 Agent 处理问题',
    investigate: '让 Agent 排查问题',
  }
  return (
    <section className="shrink-0 space-y-2 bg-background px-4 py-3">
      {computerSlot}
      {mergeAction && (
        <Button
          className={warningMerge ? 'w-full bg-amber-500 text-white hover:bg-amber-600' : 'w-full'}
          disabled={mergeDisabled}
          onClick={onMerge}
        >
          {merging ? (
            <Loader2 className="mr-2 size-4 animate-spin" />
          ) : warningMerge ? (
            <CircleAlert className="mr-2 size-4" />
          ) : null}
          {merging ? '正在合并并确认平台状态…' : `合并 ${kind}`}
        </Button>
      )}
      {agentAction && (
        <Button
          className="w-full"
          variant="outline"
          disabled={!executorAgentId || agentSubmitting}
          onClick={() => onAgentAction(agentAction)}
        >
          {agentAction === 'investigate' ? '让 Agent 排查修复' : labels[agentAction]}
        </Button>
      )}
      {!executorAgentId && agentAction && (
        <p className="text-xs text-muted-foreground">任务未指定执行者，无法发送 Agent action。</p>
      )}
    </section>
  )
}

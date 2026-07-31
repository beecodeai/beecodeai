import { CircleAlert, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import type { PullRequestSnapshot } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { canonicalLinkUrl } from './pull-request-detail-utils'

export type PullRequestAction = 'merge' | 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'

export function getPullRequestActions(snapshot: PullRequestSnapshot): PullRequestAction[] {
  if (snapshot.state !== 'open' || snapshot.merge_state === 'terminal') return []
  const actions: PullRequestAction[] = snapshot.mergeable ? ['merge'] : []
  for (const condition of snapshot.merge_conditions) {
    if (condition.action && !actions.includes(condition.action)) actions.push(condition.action)
  }
  return actions
}

export function buildPullRequestAgentPrompt(
  action: Exclude<PullRequestAction, 'merge'>,
  link: PullRequestLink,
  snapshot: PullRequestSnapshot,
  executorAgentId: string,
): string {
  const mention = `[@${executorAgentId}](mention://agent/${executorAgentId})`
  const details = snapshot.merge_conditions
    .filter((condition) => condition.action === action)
    .map((condition) => condition.text)
    .join('；')
  const fallback = `平台状态为 ${snapshot.merge_state}`
  return `${mention} 请处理 ${canonicalLinkUrl(link)}：${details || fallback}。请定位原因、完成处理并更新 PR/MR。`
}

export function ActionPanel({
  actions,
  kind,
  warningMerge,
  mergeDisabled,
  executorAgentId,
  merging,
  agentSubmitting,
  onMerge,
  onAgentAction,
}: {
  actions: PullRequestAction[]
  kind: 'PR' | 'MR'
  warningMerge: boolean
  mergeDisabled: boolean
  executorAgentId: string | null
  merging: boolean
  agentSubmitting: boolean
  onMerge: () => void
  onAgentAction: (action: Exclude<PullRequestAction, 'merge'>) => void
}) {
  if (actions.length === 0) return null
  const labels: Record<Exclude<PullRequestAction, 'merge'>, string> = {
    update: `让 Agent 更新 ${kind}`,
    fix_ci: '让 Agent 修复 CI',
    resolve_conflict: '让 Agent 解决冲突',
    handle: '让 Agent 处理',
  }
  return (
    <section className="shrink-0 space-y-2 border-t bg-background px-4 py-3">
      {actions.map((action) =>
        action === 'merge' ? (
          <Button
            key={action}
            className={
              warningMerge ? 'w-full bg-amber-500 text-white hover:bg-amber-600' : 'w-full'
            }
            disabled={mergeDisabled}
            onClick={onMerge}
          >
            {merging ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : warningMerge ? (
              <CircleAlert className="mr-2 size-4" />
            ) : null}
            {merging
              ? '正在合并并确认平台状态…'
              : warningMerge
                ? `仍然合并 ${kind}`
                : `合并 ${kind}`}
          </Button>
        ) : (
          <Button
            key={action}
            className="w-full"
            variant="outline"
            disabled={!executorAgentId || agentSubmitting}
            onClick={() => onAgentAction(action)}
          >
            {labels[action]}
          </Button>
        ),
      )}
      {!executorAgentId && actions.some((action) => action !== 'merge') && (
        <p className="text-xs text-muted-foreground">任务未指定执行者，无法发送 Agent action。</p>
      )}
    </section>
  )
}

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

export function getPullRequestAction(snapshot: PullRequestSnapshot): PullRequestAction | null {
  if (
    snapshot.state !== 'open' ||
    snapshot.mergeState === 'terminal' ||
    snapshot.mergeState === 'checking'
  ) {
    return null
  }
  if (snapshot.mergeable) return 'merge'
  for (const condition of snapshot.mergeConditions) {
    if (condition.action) return condition.action
  }
  return snapshot.mergeState === 'unknown' ? 'investigate' : null
}

export function buildPullRequestAgentPrompt(
  action: Exclude<PullRequestAction, 'merge'>,
  link: PullRequestLink,
  snapshot: PullRequestSnapshot,
  executorAgentId: number,
  executorAgentName: string,
): string {
  const mention = `[@${executorAgentName}](mention://agent/${executorAgentId})`
  const details = snapshot.mergeConditions
    .filter((condition) =>
      action === 'investigate'
        ? condition.level === 'warning' || condition.level === 'blocking'
        : Boolean(condition.action),
    )
    .map((condition) => condition.text)
    .join('；')
  const fallback =
    action === 'investigate'
      ? '平台未返回可识别的合并状态，请排查平台状态与阻塞原因'
      : '平台未提供具体问题说明，请排查当前阻塞原因'
  return `${mention} 请处理 ${canonicalLinkUrl(link)}：${details || fallback}。请定位原因、完成处理并更新 PR/MR。`
}

export function ActionPanel({
  action,
  kind,
  warningMerge,
  mergeDisabled,
  executorAgentId,
  merging,
  agentSubmitting,
  onMerge,
  onAgentAction,
}: {
  action: PullRequestAction | null
  kind: 'PR' | 'MR'
  warningMerge: boolean
  mergeDisabled: boolean
  executorAgentId: number | null
  merging: boolean
  agentSubmitting: boolean
  onMerge: () => void
  onAgentAction: (action: Exclude<PullRequestAction, 'merge'>) => void
}) {
  if (!action) return null
  const labels: Record<Exclude<PullRequestAction, 'merge'>, string> = {
    update: `让 Agent 更新 ${kind}`,
    fix_ci: '让 Agent 修复 CI',
    resolve_conflict: '让 Agent 解决冲突',
    handle: '让 Agent 处理问题',
    investigate: '让 Agent 排查问题',
  }
  return (
    <section className="shrink-0 space-y-2 bg-background px-4 py-3">
      {action === 'merge' ? (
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
      ) : (
        <Button
          className="w-full"
          variant="outline"
          disabled={!executorAgentId || agentSubmitting}
          onClick={() => onAgentAction(action)}
        >
          {labels[action]}
        </Button>
      )}
      {!executorAgentId && action !== 'merge' && (
        <p className="text-xs text-muted-foreground">任务未指定执行者，无法发送 Agent action。</p>
      )}
    </section>
  )
}

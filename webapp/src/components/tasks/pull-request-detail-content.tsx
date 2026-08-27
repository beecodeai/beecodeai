import { CheckCircle2, CircleAlert, CircleX, Clock3 } from 'lucide-react'
import type { PullRequestMergeCondition, PullRequestSnapshot } from '@/lib/schemas/pull-request'
import { openLink } from '@/utils/open-link'

export function SnapshotView({ snapshot }: { snapshot: PullRequestSnapshot }) {
  const terminal = snapshot.state === 'merged' || snapshot.state === 'closed'
  return (
    <div className="min-w-0 space-y-4 text-sm">
      <section className="space-y-2">
        <div className="flex items-start gap-2">
          <h2 className="min-w-0 flex-1 break-words text-lg font-semibold leading-snug">
            {snapshot.title}
          </h2>
          <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
            <StateBadge snapshot={snapshot} />
            {snapshot.isDraft && <span className="text-xs text-muted-foreground">Draft</span>}
          </div>
        </div>
        <BranchSummary snapshot={snapshot} />
        <ChangeSummary snapshot={snapshot} />
        <p className="text-xs text-muted-foreground">
          {snapshot.author ? `@${snapshot.author} · ` : ''}
          {new Date(snapshot.updatedAt).toLocaleString()}
        </p>
      </section>

      {!terminal && (
        <section className="space-y-3 pt-2">
          <div className="flex items-start gap-2 font-medium">
            <MergeStateIcon state={snapshot.mergeState} />
            <span>{mergeStateText(snapshot.mergeState)}</span>
          </div>
          {snapshot.mergeConditions.length > 0 && (
            <ul className="space-y-2">
              {snapshot.mergeConditions.map((condition) => (
                <ConditionRow
                  key={`${condition.level}:${condition.text}:${condition.url ?? ''}:${condition.action ?? ''}`}
                  condition={condition}
                />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}

function ChangeSummary({ snapshot }: { snapshot: PullRequestSnapshot }) {
  const summary = snapshot.changeSummary
  if (summary.status === 'unavailable') {
    return (
      <div className="space-y-1 text-sm text-amber-700 dark:text-amber-400">
        <p>变更: 暂不可用</p>
        <p className="whitespace-pre-wrap break-words text-xs">原因: {summary.reason}</p>
      </div>
    )
  }
  const value = (field: (typeof summary.lowerBoundFields)[number], count: number) =>
    `${count}${summary.lowerBoundFields.includes(field) ? '+' : ''}`
  return (
    <p className="text-sm text-muted-foreground">
      变更: {value('commitCount', summary.commitCount)} 提交 ·{' '}
      {value('changedFileCount', summary.changedFileCount)} 文件（删除{' '}
      {value('deletedFileCount', summary.deletedFileCount)}） · 新增{' '}
      {value('addedLineCount', summary.addedLineCount)} / 删除{' '}
      {value('deletedLineCount', summary.deletedLineCount)} 行
    </p>
  )
}

function StateBadge({ snapshot }: { snapshot: PullRequestSnapshot }) {
  if (snapshot.state === 'merged')
    return <span className="shrink-0 font-medium text-violet-600">已合并</span>
  if (snapshot.state === 'closed')
    return <span className="shrink-0 font-medium text-muted-foreground">已关闭</span>
  return <span className="shrink-0 font-medium text-emerald-600">进行中</span>
}

function BranchSummary({ snapshot }: { snapshot: PullRequestSnapshot }) {
  return (
    <div role="group" className="flex min-w-0 items-baseline gap-1.5 text-sm" aria-label="分支信息">
      <span className="shrink-0 font-semibold">{snapshot.base.label}</span>
      <span className="shrink-0 text-muted-foreground">←</span>
      <span className="min-w-0 truncate text-muted-foreground" title={snapshot.head.label}>
        {snapshot.head.label}
      </span>
      <span className="shrink-0 text-muted-foreground">·</span>
      <span className="shrink-0 font-mono text-xs text-muted-foreground" title={snapshot.head.sha}>
        {snapshot.head.sha.slice(0, 7)}
      </span>
    </div>
  )
}

function ConditionRow({ condition }: { condition: PullRequestMergeCondition }) {
  const content = (
    <>
      <ConditionIcon condition={condition} />
      <span className="min-w-0 break-words">{condition.text}</span>
    </>
  )
  return (
    <li>
      {condition.url ? (
        <a
          href={condition.url}
          onClick={(event) => {
            event.preventDefault()
            void openLink(condition.url as string)
          }}
          className="flex items-start gap-2 text-foreground hover:text-primary"
        >
          {content}
        </a>
      ) : (
        <div className="flex items-start gap-2">{content}</div>
      )}
    </li>
  )
}

function mergeStateText(state: PullRequestSnapshot['mergeState']): string {
  if (state === 'mergeable') return '可以合并'
  if (state === 'checking') return '平台正在检查合并状态，请稍后手动刷新'
  if (state === 'blocked') return '暂不可合并'
  if (state === 'conflict') return '存在合并冲突'
  if (state === 'terminal') return '已结束'
  return '平台未返回可识别的合并状态，可让 Agent 排查或手动刷新'
}

function MergeStateIcon({ state }: { state: PullRequestSnapshot['mergeState'] }) {
  if (state === 'mergeable')
    return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
  if (state === 'checking')
    return <Clock3 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
  if (state === 'blocked' || state === 'conflict')
    return <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
  return <CircleX className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
}

function ConditionIcon({ condition }: { condition: PullRequestMergeCondition }) {
  const { level } = condition
  if (level === 'success')
    return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
  if (level === 'pending')
    return <Clock3 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
  if (level === 'warning')
    return (
      <CircleAlert
        className={`mt-0.5 size-4 shrink-0 ${condition.action === 'update' ? 'text-muted-foreground' : 'text-amber-600'}`}
      />
    )
  return <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" />
}

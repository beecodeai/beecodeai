import { CheckCircle2, CircleAlert, CircleX, Clock3, ExternalLink, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Button, Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui'
import type { PullRequestCheckStatus, PullRequestSnapshot } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { getClient } from '@/services/agent-client'
import { openLink } from '@/utils/open-link'

interface PullRequestDetailSheetProps {
  link: PullRequestLink | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

const stateText: Record<NonNullable<PullRequestSnapshot['state']>, string> = {
  open: '进行中',
  closed: '已关闭',
  merged: '已合并',
}

const mergeStateText: Record<NonNullable<PullRequestSnapshot['merge_state']>, string> = {
  mergeable: '可合并',
  blocked: '被规则阻止',
  conflict: '存在冲突',
  unstable: 'CI 未通过',
  unknown: '合并状态未知',
}

export function PullRequestDetailSheet({ link, open, onOpenChange }: PullRequestDetailSheetProps) {
  const [snapshot, setSnapshot] = useState<PullRequestSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!link) return
    const client = getClient()
    if (!client) {
      setError('未连接 daemon')
      return
    }
    setLoading(true)
    setError(null)
    try {
      setSnapshot(await client.pullRequest.view({ url: link.href }))
    } catch (err) {
      setSnapshot(null)
      setError(err instanceof Error ? err.message : '读取 PR/MR 失败')
    } finally {
      setLoading(false)
    }
  }, [link])

  useEffect(() => {
    if (open && link) void load()
    if (!open) {
      setSnapshot(null)
      setError(null)
    }
  }, [open, link, load])

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[92%]">
        <DrawerHeader className="space-y-1 text-left">
          <DrawerTitle>
            <button
              type="button"
              onClick={() => link && void openLink(link.href)}
              className="inline-flex items-center gap-1 text-left hover:text-primary"
            >
              {link && formatLinkIdentity(link)}{' '}
              <ExternalLink className="size-4" aria-label="在浏览器打开" />
            </button>
          </DrawerTitle>
        </DrawerHeader>

        <div className="min-h-48 overflow-y-auto px-4 pb-5">
          {loading && <LoadingState />}
          {error && (
            <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <p className="text-destructive">{error}</p>
              <Button size="sm" variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </div>
          )}
          {snapshot && <SnapshotView snapshot={snapshot} />}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function formatLinkIdentity(link: PullRequestLink): string {
  const platform =
    link.platform === 'github' ? 'GitHub' : link.platform === 'gitlab' ? 'GitLab' : link.platform
  const marker = link.platform === 'gitlab' ? '!' : '#'
  return `${platform} · ${link.repository_path} ${marker}${link.number}`
}

function LoadingState() {
  return (
    <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" /> 正在查询平台最新状态…
    </div>
  )
}

function SnapshotView({ snapshot }: { snapshot: PullRequestSnapshot }) {
  const state = snapshot.state ? stateText[snapshot.state] : '平台未提供状态'
  const mergeState = snapshot.merge_state ? mergeStateText[snapshot.merge_state] : null
  return (
    <div className="space-y-5 text-sm">
      <section className="space-y-1">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span>{state}</span>
          {snapshot.is_draft && <span className="rounded bg-muted px-1.5 py-0.5">Draft</span>}
        </div>
        <h2 className="text-base font-semibold">{snapshot.title ?? '平台未提供标题'}</h2>
        <p className="text-muted-foreground">
          {snapshot.author ? `@${snapshot.author}` : '作者未知'}
        </p>
      </section>

      <section className="rounded-lg border p-3">
        <div className="flex items-center gap-2 font-medium">
          <MergeIcon state={snapshot.merge_state} />
          {mergeState ?? '合并状态未提供'}
        </div>
        {snapshot.behind !== null && snapshot.behind > 0 && (
          <p className="mt-2 text-amber-700 dark:text-amber-400">
            落后 base {snapshot.behind} commits
          </p>
        )}
        {snapshot.head && snapshot.base && (
          <p className="mt-2 text-muted-foreground">
            {snapshot.head.label} → {snapshot.base.label}
            {snapshot.head.sha && (
              <span className="ml-2 font-mono text-xs">{snapshot.head.sha.slice(0, 8)}</span>
            )}
          </p>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="font-medium">CI 检查</h3>
        {snapshot.checks === null && <p className="text-muted-foreground">平台未提供检查信息</p>}
        {snapshot.checks?.length === 0 && <p className="text-muted-foreground">暂无 CI 检查</p>}
        {snapshot.checks?.map((check) => (
          <a
            key={`${check.name}:${check.details_url ?? ''}`}
            href={check.details_url ?? undefined}
            onClick={(event) => {
              if (!check.details_url) return
              event.preventDefault()
              void openLink(check.details_url)
            }}
            className="flex items-center gap-2 text-foreground"
          >
            <CheckIcon status={check.status} />
            <span>{check.name}</span>
          </a>
        ))}
      </section>

      <section className="grid grid-cols-2 gap-3 border-t pt-4 text-muted-foreground">
        <div>
          <p className="text-xs">审查</p>
          <p className="text-foreground">{snapshot.review_decision ?? '平台未提供'}</p>
        </div>
        <div>
          <p className="text-xs">更新时间</p>
          <p className="text-foreground">
            {snapshot.updated_at === null
              ? '平台未提供'
              : new Date(snapshot.updated_at).toLocaleString()}
          </p>
        </div>
      </section>
    </div>
  )
}

function MergeIcon({ state }: { state: PullRequestSnapshot['merge_state'] }) {
  if (state === 'mergeable') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (state === 'conflict' || state === 'blocked' || state === 'unstable') {
    return <CircleAlert className="size-4 text-amber-600" />
  }
  return <CircleX className="size-4 text-muted-foreground" />
}

function CheckIcon({ status }: { status: PullRequestCheckStatus }) {
  if (status === 'passed') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (status === 'pending') return <Clock3 className="size-4 text-amber-600" />
  if (status === 'failed' || status === 'cancelled')
    return <CircleX className="size-4 text-destructive" />
  return <CircleAlert className="size-4 text-muted-foreground" />
}

/**
 * 记忆列表 — 用户级 / 代码库级共用页面。
 *
 * 按可信度分组卡片：已验证 → 未验证 → 草稿 · 暂不生效 → 已遗忘 → 已删除；
 * 空组不渲染；已验证 / 未验证默认展开，其余默认折叠（不持久化）。
 * 有管理权限时带 includeDeleted，已删且已生效的 quote 进入「已删除」分组；
 * 列表全量返回，分组条数从 items 按状态统计，无搜索 / 筛选 / 容量。
 */
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { MemoryEntryLite } from '@/lib/schemas/memories-api'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'
import { useUserStore } from '@/services/user-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { MEMORY_GROUPS, type MemoryGroupKey, memoryGroupOf, memoryRowMeta } from './presentation'

type MemoryListScope = 'user' | 'repo'

function emptyStateText(scope: MemoryListScope): string {
  return scope === 'repo' ? '这个代码库还没有记忆' : '还没有记忆'
}

function MemoryList({
  scope,
  ownerId,
  title,
  backButton,
  canManage,
}: {
  scope: MemoryListScope
  ownerId: number
  title: string
  backButton?: string | boolean
  canManage: boolean
}) {
  const navigate = useNavigate()
  const [items, setItems] = useState<MemoryEntryLite[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Record<MemoryGroupKey, boolean>>(
    () =>
      Object.fromEntries(MEMORY_GROUPS.map((group) => [group.key, group.defaultOpen])) as Record<
        MemoryGroupKey,
        boolean
      >,
  )

  const load = useCallback(async () => {
    const client = getClient()
    if (!client) {
      setError('未连接服务器')
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      const params =
        scope === 'user'
          ? { userId: ownerId, kind: 'quote' as const, status: 'all' as const }
          : { repoId: ownerId, kind: 'quote' as const, status: 'all' as const }
      const result = await client.memory.list(
        canManage ? { ...params, includeDeleted: true } : params,
      )
      setItems(result)
    } catch (cause) {
      setItems([])
      console.error(cause)
      setError('记忆加载失败')
    } finally {
      setLoading(false)
    }
  }, [canManage, ownerId, scope])

  useEffect(() => void load(), [load])

  const grouped = useMemo(() => {
    const map: Record<MemoryGroupKey, MemoryEntryLite[]> = {
      verified: [],
      unverified: [],
      draft: [],
      forgotten: [],
      deleted: [],
    }
    for (const item of items) {
      const key = memoryGroupOf(item)
      if (key) map[key].push(item)
    }
    for (const key of Object.keys(map) as MemoryGroupKey[]) {
      map[key].sort((a, b) => b.reinforceCount - a.reinforceCount || b.createdAt - a.createdAt)
    }
    return map
  }, [items])
  const visibleCount = MEMORY_GROUPS.reduce((total, group) => total + grouped[group.key].length, 0)

  return (
    <PageLayout>
      <PageHeader title={title} backButton={backButton} />
      <div
        className="flex-1 overflow-auto bg-[#f4f5f7]"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        <div className="space-y-3 px-4 py-4">
          {loading ? (
            [0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-[72px] animate-pulse rounded-xl border border-border bg-background"
              />
            ))
          ) : error ? (
            <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-center">
              <p className="text-sm text-destructive">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                重试
              </Button>
            </div>
          ) : visibleCount === 0 ? (
            <div className="flex min-h-[50vh] items-center justify-center px-6">
              <p className="text-sm text-muted-foreground">{emptyStateText(scope)}</p>
            </div>
          ) : (
            MEMORY_GROUPS.map((group) => {
              const rows = grouped[group.key]
              if (rows.length === 0) return null
              const open = expanded[group.key]
              return (
                <section
                  key={group.key}
                  className="overflow-hidden rounded-xl border border-border bg-background"
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() =>
                      setExpanded((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                    }
                    className={cn(
                      'flex min-h-11 w-full items-center gap-2 px-3.5 text-left text-xs font-semibold text-muted-foreground active:bg-muted/50',
                      open && 'border-b border-border',
                    )}
                  >
                    <span className="min-w-0 flex-1 text-scroll">{group.label}</span>
                    <span className="tabular-nums text-muted-foreground/70">{rows.length}</span>
                    {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  </button>
                  {open && (
                    <div className="divide-y divide-[#f1f2f4]">
                      {rows.map((entry) => (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() =>
                            navigate(`/memories/${entry.id}`, { state: { canManage } })
                          }
                          className="flex w-full items-start gap-2 px-3.5 py-3 text-left active:bg-muted/50"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block whitespace-pre-wrap break-words text-base font-medium leading-6 text-foreground">
                              {entry.content}
                            </span>
                            <span className="mt-1 block text-xs text-muted-foreground">
                              {memoryRowMeta(entry)}
                            </span>
                          </span>
                          <ChevronRight
                            size={18}
                            className="mt-0.5 shrink-0 text-muted-foreground/50"
                          />
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )
            })
          )}
        </div>
      </div>
    </PageLayout>
  )
}

function InvalidMemoryRoute() {
  return (
    <PageLayout>
      <PageHeader title="记忆" backButton="/home?tab=profile" />
      <div className="flex flex-1 items-center justify-center px-6">
        <p className="text-sm text-muted-foreground">记忆不存在</p>
      </div>
    </PageLayout>
  )
}

/** /users/:userId/memories — 自己显示「我的记忆」，他人只读显示「<名字>的记忆」。 */
export function UserMemories() {
  const { userId: userIdParam } = useParams<{ userId: string }>()
  const userId = parsePositiveIdParam(userIdParam)
  const runtime = useOptionalAppRuntime()
  const users = useUserStore((state) => state.users)
  if (userId === undefined) return <InvalidMemoryRoute />
  const isSelf = runtime?.user?.id === userId
  const displayName = users.find((user) => user.id === userId)?.displayName
  const title = isSelf ? '我的记忆' : `${displayName ?? `用户 #${userId}`}的记忆`
  return (
    <MemoryList
      scope="user"
      ownerId={userId}
      title={title}
      backButton
      canManage={isSelf || runtime?.user?.isSuperAdmin === true}
    />
  )
}

/** /repos/:repoId/memories — 代码库级记忆；库成员 / 超管可删除。 */
export function RepoMemories() {
  const { repoId: repoIdParam } = useParams<{ repoId: string }>()
  const repoId = parsePositiveIdParam(repoIdParam)
  const runtime = useOptionalAppRuntime()
  const repos = useRepoStore((state) => state.repos)
  if (repoId === undefined) return <InvalidMemoryRoute />
  const repo = repos.find((item) => item.id === repoId)
  const canManage = runtime?.user?.isSuperAdmin === true || repo !== undefined
  return (
    <MemoryList
      scope="repo"
      ownerId={repoId}
      title={repo ? `${repo.name}的记忆` : '记忆'}
      backButton={`/repos/${repoId}`}
      canManage={canManage}
    />
  )
}

/**
 * 记忆列表 — 我的 / 团队两个 tab。
 *
 * 分组卡片：已验证 → 未验证 → 草稿 · 暂不生效 → 已遗忘 → 已删除；
 * 空组不渲染；已验证 / 未验证默认展开，其余默认折叠（不持久化）。
 * 团队 tab 默认团队：URL ?team → 团队 store 的 activeTeamId（真实团队）→ 第一个可见团队。
 * 他人个人记忆仍走 /users/:userId/memories，不显示团队 tab。
 */
import { Check, ChevronDown, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { MemoryEntryLite } from '@/lib/schemas/memories-api'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { MEMORY_GROUPS, type MemoryGroupKey, memoryGroupOf, memoryRowMeta } from './presentation'

type MemoryListScope = 'user' | 'team'

function emptyStateText(scope: MemoryListScope): string {
  return scope === 'team' ? '这个团队还没有记忆' : '还没有记忆'
}

/** 列表内容；外层的页面头 / tab / 滚动容器由调用方提供。 */
function MemoryList({
  scope,
  ownerId,
  canManage,
}: {
  scope: MemoryListScope
  ownerId: number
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
          : { teamId: ownerId, kind: 'quote' as const, status: 'all' as const }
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

  if (loading) {
    return (
      <div className="space-y-3 px-4 py-4">
        {[0, 1, 2].map((index) => (
          <div
            key={index}
            className="h-[72px] animate-pulse rounded-xl border border-border bg-background"
          />
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          重试
        </Button>
      </div>
    )
  }

  if (visibleCount === 0) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center px-6">
        <p className="text-sm text-muted-foreground">{emptyStateText(scope)}</p>
      </div>
    )
  }

  return (
    <div className="space-y-3 px-4 py-4">
      {MEMORY_GROUPS.map((group) => {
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
              onClick={() => setExpanded((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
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
                    onClick={() => navigate('/memories/' + entry.id, { state: { canManage } })}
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
                    <ChevronRight size={18} className="mt-0.5 shrink-0 text-muted-foreground/50" />
                  </button>
                ))}
              </div>
            )}
          </section>
        )
      })}
    </div>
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

/** /memories — 当前用户「我的」+ 可见团队「团队」两个 tab。 */
export function MemoriesPage() {
  const runtime = useOptionalAppRuntime()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const teams = useTeamStore((state) => state.teams)
  const activeTeamId = useTeamStore((state) => state.activeTeamId)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const [tab, setTab] = useState<'user' | 'team'>('user')
  const [selectedTeamId, setSelectedTeamId] = useState<number | null>(null)
  const [teamSheetOpen, setTeamSheetOpen] = useState(false)

  const requestedTeamId = Number(searchParams.get('team'))
  const requestedTeam = Number.isSafeInteger(requestedTeamId)
    ? teams.find((team) => team.id === requestedTeamId)
    : undefined

  useEffect(() => {
    if (teams.length === 0) void fetchTeams()
  }, [fetchTeams, teams.length])

  useEffect(() => {
    if (teams.length === 0) return
    if (requestedTeam) {
      setSelectedTeamId(requestedTeam.id)
      setTab('team')
      return
    }
    setSelectedTeamId((previous) => {
      if (previous !== null && teams.some((team) => team.id === previous)) return previous
      return teams.find((team) => team.id === activeTeamId)?.id ?? teams[0]?.id ?? null
    })
  }, [activeTeamId, requestedTeam, teams])

  const selectedTeam = teams.find((team) => team.id === selectedTeamId) ?? teams[0]
  const currentUserId = runtime?.user?.id

  const selectTab = (next: 'user' | 'team') => {
    setTab(next)
    if (next === 'user') {
      setSearchParams({}, { replace: true })
      return
    }
    if (teams.length <= 1) return
    setTeamSheetOpen(true)
  }

  const selectTeam = (teamId: number) => {
    setSelectedTeamId(teamId)
    setTab('team')
    setTeamSheetOpen(false)
    setSearchParams({ team: String(teamId) }, { replace: true })
  }

  const goTeams = () => navigate('/teams')

  return (
    <PageLayout>
      <PageHeader title="记忆" backButton={true} />
      <div
        className="flex-1 overflow-auto bg-[#f4f5f7]"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        <div
          role="tablist"
          aria-label="记忆范围"
          className="flex gap-1 overflow-x-auto border-b border-border bg-background px-3 py-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'user'}
            onClick={() => selectTab('user')}
            className={cn(
              'min-h-10 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm font-medium',
              tab === 'user'
                ? 'bg-foreground text-background'
                : 'text-muted-foreground active:bg-muted',
            )}
          >
            我的
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'team'}
            onClick={() => selectTab('team')}
            className={cn(
              'flex min-h-10 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-3 text-sm font-medium',
              tab === 'team'
                ? 'bg-foreground text-background'
                : 'text-muted-foreground active:bg-muted',
            )}
          >
            <span>{selectedTeam ? '团队：' + selectedTeam.name : '团队'}</span>
            {teams.length > 1 ? <ChevronDown size={16} /> : null}
          </button>
        </div>

        {tab === 'user' ? (
          currentUserId === undefined ? (
            <div className="flex min-h-[50vh] items-center justify-center px-6">
              <p className="text-sm text-muted-foreground">未登录</p>
            </div>
          ) : (
            <MemoryList scope="user" ownerId={currentUserId} canManage />
          )
        ) : teams.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm text-muted-foreground">还没有团队，团队记忆需要先创建团队</p>
            <Button variant="outline" size="sm" onClick={goTeams}>
              去团队
            </Button>
          </div>
        ) : selectedTeam === undefined ? (
          <div className="flex min-h-[50vh] items-center justify-center px-6">
            <p className="text-sm text-muted-foreground">团队加载失败</p>
          </div>
        ) : (
          <MemoryList scope="team" ownerId={selectedTeam.id} canManage />
        )}
      </div>

      <Drawer open={teamSheetOpen} onOpenChange={setTeamSheetOpen}>
        <DrawerContent className="max-h-[70vh]">
          <DrawerHeader>
            <DrawerTitle>选择团队</DrawerTitle>
            <DrawerDescription className="sr-only">选择要查看记忆的团队</DrawerDescription>
          </DrawerHeader>
          <div className="overflow-y-auto px-2 pb-6">
            {teams.map((team) => (
              <button
                type="button"
                key={team.id}
                onClick={() => selectTeam(team.id)}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-[15px] text-foreground active:bg-muted"
              >
                <span className="min-w-0 flex-1 text-scroll">{team.name}</span>
                {team.id === selectedTeam?.id ? <Check size={18} /> : null}
              </button>
            ))}
          </div>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}

/** /users/:userId/memories — 他人个人记忆只读；本人进 /memories。 */
export function UserMemories() {
  const { userId: userIdParam } = useParams<{ userId: string }>()
  const userId = parsePositiveIdParam(userIdParam)
  const runtime = useOptionalAppRuntime()
  const users = useUserStore((state) => state.users)
  if (userId === undefined) return <InvalidMemoryRoute />
  if (runtime?.user?.id === userId) return <Navigate to="/memories" replace />
  const displayName = users.find((user) => user.id === userId)?.displayName
  return (
    <PageLayout>
      <PageHeader title={displayName ? displayName + '的记忆' : '记忆'} backButton />
      <div
        className="flex-1 overflow-auto bg-[#f4f5f7]"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        <MemoryList
          scope="user"
          ownerId={userId}
          canManage={runtime?.user?.isSuperAdmin === true}
        />
      </div>
    </PageLayout>
  )
}

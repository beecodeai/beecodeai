import { Key, Loader2, Plus, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { CollapsibleGroup } from '@/components/collapsible-group'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { SearchInput } from '@/components/search-input'
import { Button } from '@/components/ui'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { useCredentialStore } from '@/services/credential-store'
import { useTeamStore } from '@/services/team-store'

/** 分组；临时凭证是任务自动产生的次要分组，默认折叠。 */
type Group = { key: string; title: string; items: CredentialSummary[]; defaultOpen: boolean }

function byName(a: CredentialSummary, b: CredentialSummary) {
  return a.name.localeCompare(b.name) || a.id - b.id
}

function byTaskThenName(a: CredentialSummary, b: CredentialSummary) {
  return (a.taskTitle ?? '').localeCompare(b.taskTitle ?? '') || byName(a, b)
}

function groupsOf(
  items: CredentialSummary[],
  currentUserId: number | undefined,
  isSuperAdmin: boolean,
  teamFilter: number,
): Group[] {
  // 服务端已按「软删=删除」过滤；这里只做分组。
  const visible = items
  if (teamFilter > 0) {
    const teamItems = visible
      .filter((item) => item.scope === 'team' && item.teamId === teamFilter)
      .sort(byName)
    if (teamItems.length === 0) return []
    return [
      {
        key: 'team:' + String(teamFilter),
        title: teamItems[0]?.teamName ?? '团队',
        items: teamItems,
        defaultOpen: true,
      },
    ]
  }

  const groups: Group[] = []
  const personal = visible
    .filter(
      (item) =>
        item.scope === 'personal' &&
        (isSuperAdmin || currentUserId === undefined || item.ownerUserId === currentUserId),
    )
    .sort(byName)
  if (personal.length > 0) {
    groups.push({
      key: 'personal',
      title: isSuperAdmin ? '个人' : '我的（个人）',
      items: personal,
      defaultOpen: true,
    })
  }

  const teams = new Map<number, { name: string; items: CredentialSummary[] }>()
  for (const item of visible) {
    if (item.scope !== 'team' || item.teamId === null) continue
    const group = teams.get(item.teamId) ?? { name: item.teamName ?? '团队', items: [] }
    group.items.push(item)
    teams.set(item.teamId, group)
  }
  for (const [teamId, group] of [...teams.entries()].sort((a, b) =>
    a[1].name.localeCompare(b[1].name),
  )) {
    groups.push({
      key: 'team:' + String(teamId),
      title: group.name,
      items: group.items.sort(byName),
      defaultOpen: true,
    })
  }

  // 临时凭证是任务运行时自动产生的，不在用户主动管理的范围内；放到末尾、默认折叠。
  const task = visible.filter((item) => item.scope === 'task').sort(byTaskThenName)
  if (task.length > 0)
    groups.push({ key: 'task', title: '临时凭证', items: task, defaultOpen: false })

  return groups
}

function subtitleOf(item: CredentialSummary): string | null {
  if (item.scope === 'task') return item.taskTitle ?? '任务临时凭证'
  return null
}

export function CredentialsList() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const teamFilter = Number(searchParams.get('team') ?? 0)
  const runtime = useOptionalAppRuntime()
  const isSuperAdmin = runtime?.user?.isSuperAdmin === true
  const currentUserId = runtime?.user?.id
  const items = useCredentialStore((state) => state.credentials)
  const loading = useCredentialStore((state) => state.loading)
  const error = useCredentialStore((state) => state.error)
  const loaded = useCredentialStore((state) => state.loaded)
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)
  const teams = useTeamStore((state) => state.teams)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const [query, setQuery] = useState('')

  useEffect(() => {
    // 启动时已全局加载；深链/刷新等 store 还没完成时补一次。
    if (!loaded) void fetchCredentials()
  }, [loaded, fetchCredentials])

  useEffect(() => {
    if (teams.length === 0) void fetchTeams()
  }, [teams.length, fetchTeams])

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (keyword === '') return items
    return items.filter((item) => item.name.toLowerCase().includes(keyword))
  }, [items, query])
  const searching = query.trim() !== ''

  const groups = useMemo(
    () => groupsOf(filtered, currentUserId, isSuperAdmin, teamFilter),
    [filtered, currentUserId, isSuperAdmin, teamFilter],
  )

  const filterTeamName =
    teams.find((team) => team.id === teamFilter)?.name ??
    items.find((item) => item.teamId === teamFilter)?.teamName ??
    '团队'
  const createHref =
    teamFilter > 0 ? '/credentials/create?team=' + String(teamFilter) : '/credentials/create'
  const emptyText = query.trim()
    ? '没有匹配的凭证'
    : teamFilter > 0
      ? '该团队还没有凭证'
      : '还没有凭证'

  return (
    <PageLayout>
      <PageHeader
        title="凭证"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建凭证"
            onClick={() => navigate(createHref)}
          >
            <Plus size={20} />
          </Button>
        }
      />
      {/* 筛选与搜索固定在顶部，不随列表滚动；与代码库列表一致。 */}
      <div className="shrink-0 bg-background px-3 py-2">
        {teamFilter > 0 && (
          <div className="flex items-center gap-2 pb-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1 text-[13px] text-primary">
              筛选：{filterTeamName}
              <button
                type="button"
                aria-label="清除团队筛选"
                onClick={() => navigate('/credentials', { replace: true })}
              >
                <X size={13} />
              </button>
            </span>
          </div>
        )}
        <SearchInput value={query} onChange={setQuery} placeholder="搜索凭证" />
      </div>
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {/* 没有数据时整屏加载/报错（首屏与重试都覆盖）；已有数据时刷新保留列表，失败只在顶部提示。 */}
        {error !== null && items.length > 0 ? (
          <p className="px-4 pt-3 text-sm text-destructive">{error}</p>
        ) : null}
        {loading && items.length === 0 ? (
          <div className="flex min-h-[50vh] items-center justify-center text-muted-foreground">
            <Loader2 size={20} className="animate-spin" />
          </div>
        ) : error !== null && items.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 px-6 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void fetchCredentials({ force: true })}
            >
              重试
            </Button>
          </div>
        ) : groups.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Key size={32} />
            </div>
            <p className="text-sm">{emptyText}</p>
            {!query.trim() && (
              <Button variant="primary" size="default" onClick={() => navigate(createHref)}>
                新建凭证
              </Button>
            )}
          </div>
        ) : (
          <div className="animate-page-enter pb-6">
            {groups.map((group) => (
              <CollapsibleGroup
                key={group.key}
                title={group.title}
                count={group.items.length}
                defaultOpen={group.defaultOpen}
                forceExpanded={searching}
              >
                {group.items.map((credential) => {
                  const subtitle = subtitleOf(credential)
                  return (
                    <button
                      type="button"
                      key={credential.id}
                      onClick={() => navigate('/credentials/' + String(credential.id) + '/detail')}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                    >
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent">
                        <Key size={18} className="text-accent-foreground" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-scroll text-[17px] font-medium text-foreground">
                          {credential.name}
                        </div>
                        {subtitle && (
                          <div className="truncate text-xs text-muted-foreground">{subtitle}</div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {credential.frozen && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            已冻结
                          </span>
                        )}
                      </div>
                    </button>
                  )
                })}
              </CollapsibleGroup>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

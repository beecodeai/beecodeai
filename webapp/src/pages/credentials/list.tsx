import { Key, Loader2, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { useCredentialStore } from '@/services/credential-store'

type Tab = 'personal' | 'team'
type Group = { key: string; title: string; items: CredentialSummary[] }

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'personal', label: '个人' },
  { key: 'team', label: '团队' },
]

function byName(a: CredentialSummary, b: CredentialSummary) {
  return a.name.localeCompare(b.name) || a.id - b.id
}

function byTeamThenName(a: CredentialSummary, b: CredentialSummary) {
  return (
    (a.teamName ?? '').localeCompare(b.teamName ?? '') ||
    a.name.localeCompare(b.name) ||
    a.id - b.id
  )
}

function subtitleOf(item: CredentialSummary): string {
  const count = String(item.taskCount) + ' 个任务在用'
  if (item.scope === 'personal') return count
  if (item.scope === 'task') return item.taskTitle ?? '任务临时凭证'
  const team = item.teamName ?? '团队'
  return item.autoMaterialize ? team + ' · ' + count + ' · 建任务时自动带上' : team + ' · ' + count
}

/** 超管：全部凭证按归属分三段展示（含已删除），否则 API 有、界面看不到。 */
function superAdminGroups(items: CredentialSummary[]): Group[] {
  const personal = items.filter((item) => item.scope === 'personal').sort(byName)
  const team = items.filter((item) => item.scope === 'team').sort(byTeamThenName)
  const task = items
    .filter((item) => item.scope === 'task')
    .sort((a, b) => (a.taskTitle ?? '').localeCompare(b.taskTitle ?? '') || byName(a, b))
  const groups: Group[] = []
  if (personal.length > 0) groups.push({ key: 'personal', title: '个人', items: personal })
  if (team.length > 0) groups.push({ key: 'team', title: '团队', items: team })
  if (task.length > 0) groups.push({ key: 'task', title: '任务临时', items: task })
  return groups
}

export function CredentialsList() {
  const navigate = useNavigate()
  const runtime = useOptionalAppRuntime()
  const isSuperAdmin = runtime?.user?.isSuperAdmin === true
  const currentUserId = runtime?.user?.id
  const items = useCredentialStore((state) => state.credentials)
  const loading = useCredentialStore((state) => state.loading)
  const error = useCredentialStore((state) => state.error)
  const loaded = useCredentialStore((state) => state.loaded)
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)
  const [tab, setTab] = useState<Tab>('personal')
  const [query, setQuery] = useState('')

  useEffect(() => {
    // 启动时已全局加载；深链/刷新等 store 还没完成时补一次。
    if (!loaded) void fetchCredentials()
  }, [loaded, fetchCredentials])

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return keyword === ''
      ? items
      : items.filter((item) => item.name.toLowerCase().includes(keyword))
  }, [items, query])

  const groups = useMemo<Group[]>(() => {
    if (isSuperAdmin) return superAdminGroups(filtered)
    if (tab === 'personal') {
      const personal = filtered
        .filter(
          (item) =>
            item.scope === 'personal' &&
            !item.deleted &&
            (currentUserId === undefined || item.ownerUserId === currentUserId),
        )
        .sort(byName)
      return personal.length > 0 ? [{ key: 'personal', title: '个人', items: personal }] : []
    }
    const team = filtered
      .filter((item) => item.scope === 'team' && !item.deleted)
      .sort(byTeamThenName)
    return team.length > 0 ? [{ key: 'team', title: '团队', items: team }] : []
  }, [filtered, isSuperAdmin, tab, currentUserId])

  const emptyText = query.trim()
    ? '没有匹配的凭证'
    : tab === 'personal'
      ? '还没有个人凭证'
      : '还没有团队凭证'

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
            onClick={() => navigate('/credentials/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {!isSuperAdmin && (
          <div className="grid grid-cols-2 gap-2 px-4 pt-3">
            {TABS.map((item) => (
              <Button
                key={item.key}
                type="button"
                variant={tab === item.key ? 'primary' : 'outline'}
                onClick={() => setTab(item.key)}
              >
                {item.label}
              </Button>
            ))}
          </div>
        )}
        <div className="px-4 pt-3">
          <div className="relative">
            <Search
              size={16}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索凭证"
              className="pl-9"
            />
          </div>
        </div>

        {loading ? (
          <div className="flex min-h-[50vh] items-center justify-center text-muted-foreground">
            <Loader2 size={20} className="animate-spin" />
          </div>
        ) : error ? (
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
              <Button
                variant="primary"
                size="default"
                onClick={() => navigate('/credentials/create')}
              >
                新建凭证
              </Button>
            )}
          </div>
        ) : (
          <div className="mt-2 animate-page-enter pb-6">
            {groups.map((group) => (
              <div key={group.key}>
                <div className="px-4 pb-1 pt-4 text-xs font-medium text-muted-foreground">
                  {group.title}
                </div>
                {group.items.map((credential) => (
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
                      <div className="truncate text-xs text-muted-foreground">
                        {subtitleOf(credential)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {credential.autoMaterialize && (
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
                          自动
                        </span>
                      )}
                      {credential.frozen && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          已冻结
                        </span>
                      )}
                      {credential.deleted && (
                        <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                          已删除
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

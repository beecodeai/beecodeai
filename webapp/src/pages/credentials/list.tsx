import { Key, Loader2, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'

type Group = { key: string; title: string; items: CredentialSummary[] }

function buildGroups(items: CredentialSummary[]): Group[] {
  const personal: CredentialSummary[] = []
  const tasks: CredentialSummary[] = []
  const byRepo = new Map<number, CredentialSummary[]>()
  for (const item of items) {
    // task 凭证 ownerRepoId 也是 null，必须先判 scope，否则会被并进「我的（个人）」。
    if (item.scope === 'task') {
      tasks.push(item)
      continue
    }
    if (item.ownerRepoId === null) {
      personal.push(item)
      continue
    }
    const list = byRepo.get(item.ownerRepoId) ?? []
    list.push(item)
    byRepo.set(item.ownerRepoId, list)
  }
  const groups: Group[] = []
  if (personal.length > 0) groups.push({ key: 'personal', title: '我的（个人）', items: personal })
  if (tasks.length > 0) groups.push({ key: 'task', title: '临时凭证', items: tasks })
  for (const [repoId, list] of [...byRepo.entries()].sort((a, b) => a[0] - b[0])) {
    groups.push({
      key: 'repo-' + String(repoId),
      title: list[0]?.ownerRepoName ?? '代码库 #' + String(repoId),
      items: list,
    })
  }
  return groups
}

export function CredentialsList() {
  const navigate = useNavigate()
  const [items, setItems] = useState<CredentialSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    const client = getClient()
    if (!client) {
      setLoading(false)
      return
    }
    let cancelled = false
    client.credential
      .list()
      .then((rows) => {
        if (!cancelled) setItems(rows)
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorText(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const groups = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const filtered =
      keyword === '' ? items : items.filter((item) => item.name.toLowerCase().includes(keyword))
    return buildGroups(filtered)
  }, [items, query])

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
          </div>
        ) : groups.length === 0 ? (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Key size={32} />
            </div>
            <p className="text-sm">{query.trim() ? '没有匹配的凭证' : '还没有凭证'}</p>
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
                      <div className="truncate text-[17px] font-medium text-foreground">
                        {credential.name}
                      </div>
                      {credential.scope === 'task' && credential.taskTitle && (
                        <div className="truncate text-xs text-muted-foreground">
                          {credential.taskTitle}
                        </div>
                      )}
                    </div>
                    {credential.frozen && (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        已冻结
                      </span>
                    )}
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

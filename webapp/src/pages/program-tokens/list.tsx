import { ChevronRight, Loader2, Plus, Puzzle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { ProgramTokenSummary } from '@/lib/sdk/modules/program-token.js'
import { getClient } from '@/services/agent-client'
import { lastUsedLabel } from './relative-time'

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('客户端尚未初始化')
  return client
}

export function ProgramTokensList() {
  const navigate = useNavigate()
  const [items, setItems] = useState<ProgramTokenSummary[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      setItems(await requireClient().programToken.list())
    } catch (error) {
      setItems([])
      setLoadError(errorText(error))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const create = async () => {
    const trimmed = name.trim()
    if (trimmed.length === 0 || creating) return
    setCreating(true)
    try {
      const created = await requireClient().programToken.create({ name: trimmed })
      setCreateOpen(false)
      setName('')
      // 刚创建的令牌只显示这一次；详情页从路由 state 拿，刷新后走「查看令牌」。
      navigate(`/program-tokens/${created.id}`, { state: { token: created.token } })
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setCreating(false)
    }
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader
        title="程序令牌"
        backButton="/settings"
        backButtonReplace
        rightAction={
          <Button
            variant="ghost"
            size="icon"
            aria-label="新建程序令牌"
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <main className="flex-1 overflow-auto pb-6">
        {loadError !== null && (
          <div className="p-4">
            <div className="rounded-xl bg-background p-4 text-sm text-destructive">
              <p>{loadError}</p>
              <Button variant="outline" size="sm" className="mt-3" onClick={() => void load()}>
                重试
              </Button>
            </div>
          </div>
        )}

        {loadError === null && items === null && (
          <div className="flex items-center justify-center gap-2 p-10 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        )}

        {loadError === null && items !== null && items.length === 0 && (
          <div className="flex flex-col items-center gap-3 p-10 text-center">
            <Puzzle size={32} className="text-muted-foreground" />
            <p className="text-sm text-muted-foreground">还没有程序令牌</p>
            <Button variant="outline" onClick={() => setCreateOpen(true)}>
              新建程序令牌
            </Button>
          </div>
        )}

        {loadError === null && items !== null && items.length > 0 && (
          <ul className="mt-3 divide-y divide-border bg-background">
            {items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/60"
                  onClick={() => navigate(`/program-tokens/${item.id}`)}
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
                    <Puzzle size={18} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[17px] font-medium text-foreground">
                      {item.name}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {lastUsedLabel(item.lastUsedAt)}
                    </span>
                  </span>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>

      <Dialog
        open={createOpen}
        onOpenChange={(open) => (open ? setCreateOpen(true) : setCreateOpen(false))}
      >
        <DialogContent className="top-[12%] max-w-sm translate-y-0">
          <DialogHeader>
            <DialogTitle>新建程序令牌</DialogTitle>
            <DialogDescription>名称用来区分是哪段程序在调用。</DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如：GitHub 消息轮询"
            maxLength={100}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void create()
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button disabled={name.trim().length === 0 || creating} onClick={() => void create()}>
              {creating ? '创建中…' : '创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}

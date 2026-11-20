import { ChevronRight, Loader2, Plus, Puzzle } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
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
  const [createError, setCreateError] = useState<string | null>(null)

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

  const closeCreate = () => {
    setCreateOpen(false)
    setName('')
    setCreateError(null)
  }

  const handleCreateOpenChange = (open: boolean) => {
    if (open) {
      setCreateOpen(true)
      return
    }
    // 创建请求进行中不允许关闭，避免请求成功时页面已被取消。
    if (creating) return
    closeCreate()
  }

  const create = async () => {
    const trimmed = name.trim()
    if (trimmed.length === 0 || creating) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await requireClient().programToken.create({ name: trimmed })
      closeCreate()
      // 刚创建的令牌只显示这一次；详情页从路由 state 拿，刷新后走「查看令牌」。
      navigate(`/program-tokens/${created.id}`, { state: { token: created.token } })
    } catch (error) {
      setCreateError(errorText(error))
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
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="新建程序令牌"
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <main className="flex-1 overflow-auto pb-6">
        {loadError !== null && (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm text-destructive">{loadError}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              重试
            </Button>
          </div>
        )}

        {loadError === null && items === null && (
          <div className="flex min-h-[50vh] items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        )}

        {loadError === null && items !== null && items.length === 0 && (
          <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-center text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background shadow-sm">
              <Puzzle size={32} />
            </div>
            <p className="text-sm">还没有程序令牌</p>
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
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

      <Dialog open={createOpen} onOpenChange={handleCreateOpenChange}>
        <DialogContent className="top-[12%] w-[calc(100%_-_2rem)] max-w-sm translate-y-0">
          <DialogHeader className="space-y-2">
            <DialogTitle>新建程序令牌</DialogTitle>
            <DialogDescription>名称用来区分是哪段程序在调用。</DialogDescription>
          </DialogHeader>
          <div className="mt-4">
            <Input
              aria-label="名称"
              autoFocus
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                if (createError !== null) setCreateError(null)
              }}
              placeholder="例如：GitHub 消息轮询"
              maxLength={100}
              error={createError ?? undefined}
              onKeyDown={(event) => {
                // 中文输入法选词时的 Enter 不是提交。
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') void create()
              }}
            />
          </div>
          <DialogFooter className="mt-4 gap-2">
            <Button variant="outline" size="lg" disabled={creating} onClick={closeCreate}>
              取消
            </Button>
            <Button
              variant="primary"
              size="lg"
              disabled={name.trim().length === 0 || creating}
              onClick={() => void create()}
            >
              {creating && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {creating ? '创建中…' : '创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}

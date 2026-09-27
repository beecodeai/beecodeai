import { Bot, Brain, Check, GitMerge, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormField,
  Input,
} from '@/components/ui'
import { memoryErrorMessage } from '@/pages/memories/error-message'
import { MemoryManagement } from '@/pages/memories/management'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function MemoryPoolForm() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  const poolId = parsePositiveIdParam(id)
  const isCreate = poolId === undefined
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const renamePool = useMemoryPoolStore((state) => state.renamePool)
  const mergePools = useMemoryPoolStore((state) => state.mergePools)
  const deletePool = useMemoryPoolStore((state) => state.deletePool)
  const createPool = useMemoryPoolStore((state) => state.createPool)
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const pool = pools.find((item) => item.id === poolId)
  const members = useMemo(
    () => agents.filter((agent) => agent.memoryPoolId === poolId),
    [agents, poolId],
  )
  const [name, setName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [sourceIds, setSourceIds] = useState<number[]>([])
  const [memoryCount, setMemoryCount] = useState<number | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [merging, setMerging] = useState(false)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    void fetchPools()
    void fetchAgents()
  }, [fetchAgents, fetchPools])

  // 名称输入跟随中心事实：池改名回流后清空本地草稿
  useEffect(() => {
    if (pool) setName(pool.name)
  }, [pool])

  useEffect(() => {
    if (!mergeOpen) return
    setSourceIds([])
  }, [mergeOpen])

  useEffect(() => {
    if (!deleteOpen || !pool) return
    const currentPool = pool
    const client = getClient()
    if (!client) return
    let cancelled = false
    setMemoryCount(null)
    client.memory
      .list({ scope: 'agent', memoryPoolId: currentPool.id })
      .then((state) => {
        if (!cancelled) setMemoryCount(state.items.length)
      })
      .catch(() => {
        if (!cancelled) setMemoryCount(null)
      })
    return () => {
      cancelled = true
    }
  }, [deleteOpen, pool])

  const nameDirty = Boolean(pool) && name.trim() !== '' && name.trim() !== pool?.name

  async function rename() {
    if (!pool || !nameDirty || renaming) return
    setRenaming(true)
    try {
      await renamePool(pool.id, name.trim())
      toast.success('记忆池已改名')
    } catch (cause) {
      toast.error(memoryErrorMessage(cause, '改名失败'))
    } finally {
      setRenaming(false)
    }
  }

  async function merge() {
    if (!pool || merging) return
    setMerging(true)
    try {
      const target = await mergePools(pool.id, sourceIds)
      setMergeOpen(false)
      navigate(`/memory-pools/${target.id}`, { replace: true })
    } catch (cause) {
      toast.error(memoryErrorMessage(cause, '合并失败'))
    } finally {
      setMerging(false)
    }
  }

  async function remove() {
    if (!pool || deleting) return
    setDeleting(true)
    try {
      await deletePool(pool.id)
      setDeleteOpen(false)
      toast.success('记忆池已删除')
      navigate('/memory-pools', { replace: true })
    } catch (cause) {
      toast.error(memoryErrorMessage(cause, '删除失败'))
    } finally {
      setDeleting(false)
    }
  }

  async function create() {
    const value = name.trim()
    if (!value || creating) return
    setCreating(true)
    try {
      const created = await createPool(value)
      toast.success('记忆池已创建')
      // 创建后切到新记忆池的编辑页（同一组件），不跳列表
      navigate(`/memory-pools/${created.id}`, { replace: true })
    } catch (cause) {
      toast.error(memoryErrorMessage(cause, '创建失败'))
    } finally {
      setCreating(false)
    }
  }

  if (isCreate) {
    return (
      <PageLayout>
        <PageHeader title="创建记忆池" backButton="/memory-pools" />
        <div className="flex-1 overflow-auto">
          <div className="mt-2 divide-y divide-border">
            <FormField label="名称" required>
              <Input
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：前端经验"
                autoComplete="off"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && name.trim() && !creating) void create()
                }}
              />
            </FormField>
          </div>
          <p className="px-4 py-3 text-xs leading-relaxed text-muted-foreground">
            记忆池存放 Agent 的长期记忆，创建后可将 Agent 绑定到池。
          </p>
        </div>
        <PageFooter>
          <Button
            size="lg"
            className="w-full"
            disabled={!name.trim() || creating}
            onClick={() => void create()}
          >
            {creating ? '创建中…' : '创建'}
          </Button>
        </PageFooter>
      </PageLayout>
    )
  }

  const mergeCandidates = pools.filter((item) => item.id !== poolId)

  const header = pool ? (
    <div className="mt-2 divide-y divide-border">
      <section className="px-4 py-4" aria-label="记忆池信息">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Brain size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[17px] font-medium">{pool.name}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {members.length === 0 ? '暂无 Agent 绑定' : `${members.length} 个 Agent 共用并维护`}
            </p>
          </div>
        </div>
        {members.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {members.map((agent) => (
              <button
                type="button"
                key={agent.id}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-3 py-1.5 text-xs"
                onClick={() => navigate(`/agents/${agent.id}`)}
              >
                <Bot size={13} /> {agent.name}
              </button>
            ))}
          </div>
        )}
      </section>
      <section className="px-4 py-4" aria-label="重命名记忆池">
        <FormField label="名称">
          <div className="flex items-center gap-2">
            <Input
              aria-label="记忆池名称"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && nameDirty) void rename()
              }}
            />
            {nameDirty && (
              <Button size="sm" onClick={() => void rename()} disabled={renaming}>
                {renaming ? '保存中…' : '保存'}
              </Button>
            )}
          </div>
        </FormField>
      </section>
      {mergeCandidates.length > 0 && (
        <section
          className="flex items-center justify-between gap-4 px-4 py-4"
          aria-label="合并其他记忆池"
        >
          <div>
            <p className="text-sm font-medium">合并其他记忆池</p>
            <p className="mt-1 text-xs text-muted-foreground">
              把其他池的 Agent 和 Memory 转入当前池
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setMergeOpen(true)}>
            <GitMerge size={16} className="mr-1" /> 合并
          </Button>
        </section>
      )}
      <section
        className="flex items-center justify-between gap-4 px-4 py-4"
        aria-label="删除记忆池"
      >
        <div>
          <p className="text-sm font-medium text-destructive">删除记忆池</p>
          <p className="mt-1 text-xs text-muted-foreground">
            池内 Memory 停止使用，绑定的 Agent 解除绑定
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="text-destructive"
          onClick={() => setDeleteOpen(true)}
        >
          <Trash2 size={16} className="mr-1" /> 删除
        </Button>
      </section>
    </div>
  ) : undefined

  return (
    <>
      <MemoryManagement
        scope="agent"
        ownerId={poolId}
        title={pool?.name ?? '记忆池'}
        backButton="/memory-pools"
        headerContent={header}
      />
      <Drawer open={mergeOpen} onOpenChange={setMergeOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>合并到「{pool?.name}」</DrawerTitle>
            <DrawerDescription className="mt-2">
              勾选要并入当前池的记忆池；来源池的 Agent 和 Memory 会转入当前池，来源池随后删除。
            </DrawerDescription>
          </DrawerHeader>
          <div
            className="min-h-0 flex-1 overflow-auto px-4 py-1"
            role="listbox"
            aria-multiselectable
          >
            {mergeCandidates.map((item) => {
              const selected = sourceIds.includes(item.id)
              const count = agents.filter((agent) => agent.memoryPoolId === item.id).length
              return (
                <button
                  type="button"
                  key={item.id}
                  role="option"
                  aria-selected={selected}
                  className="flex w-full items-center gap-3 py-3 text-left transition-colors hover:bg-accent"
                  onClick={() =>
                    setSourceIds((ids) =>
                      ids.includes(item.id)
                        ? ids.filter((id) => id !== item.id)
                        : [...ids, item.id],
                    )
                  }
                >
                  {selected ? (
                    <Check size={18} className="shrink-0 text-primary" />
                  ) : (
                    <span className="w-[18px] shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{item.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {count === 0 ? '暂无 Agent 绑定' : `${count} 个 Agent 绑定`}
                    </p>
                  </div>
                </button>
              )
            })}
          </div>
          <DrawerFooter>
            <Button onClick={() => void merge()} disabled={sourceIds.length === 0 || merging}>
              {merging ? '合并中…' : `合并 ${sourceIds.length} 个记忆池`}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
      <Drawer open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>删除「{pool?.name}」</DrawerTitle>
            <DrawerDescription className="mt-2">
              删除后此记忆池不再显示，影响如下：
            </DrawerDescription>
          </DrawerHeader>
          <ul className="space-y-2 px-4 py-2 text-sm text-muted-foreground">
            <li>
              · 池内 {memoryCount === null ? 'Memory' : `${memoryCount} 条 Memory`} 停止参与 Agent
              记忆，数据保留可追溯
            </li>
            <li>
              ·{' '}
              {members.length === 0
                ? '当前没有 Agent 绑定此池'
                : `${members.length} 个绑定 Agent 将解除绑定，可重新绑定其他记忆池`}
            </li>
            <li>· 界面上无法恢复已删除的记忆池</li>
          </ul>
          <DrawerFooter>
            <Button variant="destructive" onClick={() => void remove()} disabled={deleting}>
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </>
  )
}

/** 记忆池编辑路由：与创建共用 MemoryPoolForm（见 ./form.tsx）。 */
export function MemoryPoolDetail() {
  return <MemoryPoolForm />
}

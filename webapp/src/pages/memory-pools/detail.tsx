import { Bot, Brain, Check, GitMerge, Pencil, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
} from '@/components/ui'
import { MemoryManagement } from '@/pages/memories/management'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function MemoryPoolDetail() {
  const navigate = useNavigate()
  const { id } = useParams<{ id: string }>()
  const poolId = parsePositiveIdParam(id)
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const renamePool = useMemoryPoolStore((state) => state.renamePool)
  const mergePools = useMemoryPoolStore((state) => state.mergePools)
  const deletePool = useMemoryPoolStore((state) => state.deletePool)
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const pool = pools.find((item) => item.id === poolId)
  const members = useMemo(
    () => agents.filter((agent) => agent.memoryPoolId === poolId),
    [agents, poolId],
  )
  const [renameOpen, setRenameOpen] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [name, setName] = useState('')
  const [sourceIds, setSourceIds] = useState<number[]>([])
  const [memoryCount, setMemoryCount] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void fetchPools()
    void fetchAgents()
  }, [fetchAgents, fetchPools])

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

  function openRename() {
    if (!pool) return
    setName(pool.name)
    setRenameOpen(true)
  }

  function openMerge() {
    setSourceIds([])
    setMergeOpen(true)
  }

  async function rename() {
    if (!pool || !name.trim()) return
    setSaving(true)
    try {
      await renamePool(pool.id, name.trim())
      setRenameOpen(false)
      toast.success('记忆池已改名')
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '改名失败')
    } finally {
      setSaving(false)
    }
  }

  async function merge() {
    if (!pool) return
    setSaving(true)
    try {
      const target = await mergePools(pool.id, sourceIds)
      setMergeOpen(false)
      toast.success(
        sourceIds.length > 0 ? `已合并 ${sourceIds.length} 个记忆池` : '没有需要合并的记忆池',
      )
      navigate(`/memory-pools/${target.id}`, { replace: true })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '合并失败')
    } finally {
      setSaving(false)
    }
  }

  async function remove() {
    if (!pool) return
    setSaving(true)
    try {
      await deletePool(pool.id)
      setDeleteOpen(false)
      toast.success('记忆池已删除')
      navigate('/memory-pools', { replace: true })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '删除失败')
    } finally {
      setSaving(false)
    }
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
      <section
        className="flex items-center justify-between gap-4 px-4 py-4"
        aria-label="重命名记忆池"
      >
        <div>
          <p className="text-sm font-medium">重命名</p>
          <p className="mt-1 text-xs text-muted-foreground">修改记忆池名称</p>
        </div>
        <Button variant="outline" size="sm" onClick={openRename}>
          <Pencil size={16} className="mr-1" /> 改名
        </Button>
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
          <Button variant="outline" size="sm" onClick={openMerge}>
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
      <Drawer open={renameOpen} onOpenChange={setRenameOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>重命名记忆池</DrawerTitle>
          </DrawerHeader>
          <div className="px-4 py-3">
            <label className="mb-1.5 block text-sm font-medium" htmlFor="memory-pool-rename">
              名称
            </label>
            <Input
              id="memory-pool-rename"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && name.trim() && !saving) void rename()
              }}
            />
          </div>
          <DrawerFooter>
            <Button onClick={() => void rename()} disabled={!name.trim() || saving}>
              {saving ? '保存中…' : '保存'}
            </Button>
            <Button variant="ghost" onClick={() => setRenameOpen(false)} disabled={saving}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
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
                  className="flex w-full items-center gap-3 py-3 text-left hover:bg-accent transition-colors"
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
            <Button onClick={() => void merge()} disabled={saving}>
              {saving
                ? '合并中…'
                : sourceIds.length > 0
                  ? `合并 ${sourceIds.length} 个记忆池`
                  : '不合并，仅关闭'}
            </Button>
            <Button variant="ghost" onClick={() => setMergeOpen(false)} disabled={saving}>
              取消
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
            <Button variant="destructive" onClick={() => void remove()} disabled={saving}>
              {saving ? '删除中…' : '删除'}
            </Button>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)} disabled={saving}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </>
  )
}

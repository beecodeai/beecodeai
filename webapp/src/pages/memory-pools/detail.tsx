import { Bot, GitMerge, Pencil } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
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
import { MemoryManagement } from '@/pages/memories/management'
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
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const pool = pools.find((item) => item.id === poolId)
  const members = useMemo(
    () => agents.filter((agent) => agent.memoryPoolId === poolId),
    [agents, poolId],
  )
  const [renameOpen, setRenameOpen] = useState(false)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [name, setName] = useState('')
  const [targetId, setTargetId] = useState<number | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void fetchPools()
    void fetchAgents()
  }, [fetchAgents, fetchPools])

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
    if (!pool || targetId === null) return
    setSaving(true)
    try {
      const target = await mergePools(pool.id, targetId)
      toast.success('记忆池已合并')
      navigate(`/memory-pools/${target.id}`, { replace: true })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '合并失败')
    } finally {
      setSaving(false)
    }
  }

  const header = pool ? (
    <section className="mb-4 rounded-xl border border-border bg-muted/20 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{pool.name}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {members.length === 0 ? '暂无 Agent 绑定' : `${members.length} 个 Agent 共用并维护`}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setName(pool.name)
              setRenameOpen(true)
            }}
          >
            <Pencil size={15} className="mr-1" /> 改名
          </Button>
          {pools.length > 1 && (
            <Button variant="outline" size="sm" onClick={() => setMergeOpen(true)}>
              <GitMerge size={15} className="mr-1" /> 合并
            </Button>
          )}
        </div>
      </div>
      {members.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2">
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
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>修改记忆池名称</DialogTitle>
          </DialogHeader>
          <Input value={name} onChange={(event) => setName(event.target.value)} />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>
              取消
            </Button>
            <Button disabled={!name.trim() || saving} onClick={() => void rename()}>
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={mergeOpen} onOpenChange={setMergeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>合并记忆池</DialogTitle>
            <DialogDescription>
              “{pool?.name}”将删除，其全部 Memory 与 Agent 转入目标池。目标池仍为 16K
              注入容量，此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {pools
              .filter((item) => item.id !== poolId)
              .map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`w-full rounded-lg border px-3 py-3 text-left text-sm ${targetId === item.id ? 'border-primary bg-primary/5' : 'border-border'}`}
                  onClick={() => setTargetId(item.id)}
                >
                  {item.name}
                </button>
              ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setMergeOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={targetId === null || saving}
              onClick={() => void merge()}
            >
              确认合并
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

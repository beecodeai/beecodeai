import { Brain, ChevronRight, Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useAgentStore } from '@/services/agent-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'

export function MemoryPoolsList() {
  const navigate = useNavigate()
  const pools = useMemoryPoolStore((state) => state.pools)
  const loading = useMemoryPoolStore((state) => state.loading)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)

  useEffect(() => {
    void fetchPools()
    void fetchAgents()
  }, [fetchAgents, fetchPools])

  return (
    <PageLayout>
      <PageHeader
        title="记忆池"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            size="icon"
            className="rounded-full"
            aria-label="创建记忆池"
            onClick={() => navigate('/memory-pools/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="flex-1 overflow-auto">
        {loading && pools.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">正在加载…</p>
        ) : pools.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Brain size={32} />
            </div>
            <p className="text-sm">还没有记忆池，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {pools.map((pool) => {
              const count = agents.filter((agent) => agent.memoryPoolId === pool.id).length
              return (
                <button
                  type="button"
                  key={pool.id}
                  className="flex w-full items-center gap-3 px-4 py-4 text-left active:bg-muted/50"
                  onClick={() => navigate(`/memory-pools/${pool.id}`)}
                >
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <Brain size={22} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[17px] font-medium">{pool.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {count === 0 ? '暂无 Agent 绑定' : `${count} 个 Agent 共用`} ·{' '}
                      {pool.memoryCount} 条记忆
                    </p>
                  </div>
                  <ChevronRight size={18} className="text-muted-foreground" />
                </button>
              )
            })}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

/**
 * Agent List Page
 *
 * 列表风格：白色背景、连续列表项、底部分割线、左侧彩色方块图标。
 */

import { Bot, ChevronRight, Plus } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { AgentAvatar } from '@/components/agent-avatar'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import { getAgentStatus, isExternalAgent, useAgentStore } from '@/services/agent-store'
import { getComputerOwnedAgentLabel, groupAgentsByComputer } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'

export function AgentsList() {
  const navigate = useNavigate()
  const { agents, loading, error, fetchAgents } = useAgentStore()
  const { providers, fetchProviders } = useProviderStore()
  const runtimeInfos = undefined
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)

  useEffect(() => {
    fetchAgents()
    if (computers.length === 0) void fetchComputers()
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [computers.length, fetchAgents, fetchComputers, providers.length, fetchProviders])

  return (
    <PageLayout>
      <PageHeader
        title="Agent"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建 Agent"
            onClick={() => navigate('/agents/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && agents.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="w-12 h-12 rounded-lg bg-muted shrink-0" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 bg-muted rounded" />
                  <div className="mt-1.5 h-3 w-40 bg-muted rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchAgents()}>
              重试
            </Button>
          </div>
        ) : agents.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Bot size={32} />
            </div>
            <p className="text-sm">还没有 Agent，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {groupAgentsByComputer(agents, computers).flatMap((group) =>
              group.agents.map((agent) => {
                const status = getAgentStatus(agent, providers, runtimeInfos)
                return (
                  <div
                    role="button"
                    aria-label={`打开 Agent ${agent.id}`}
                    tabIndex={0}
                    key={agent.id}
                    onClick={() => navigate(`/agents/${agent.id}`)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        navigate(`/agents/${agent.id}`)
                      }
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
                  >
                    <AgentAvatar agentId={agent.id} className="rounded-lg" />

                    <div className="flex-1 min-w-0">
                      <div className="text-[17px] font-medium text-foreground truncate">
                        {getComputerOwnedAgentLabel(agent, computers)}
                        {agent.order != null && (
                          <span className="ml-1.5 text-[11px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded align-middle">
                            #{agent.order}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5 truncate">
                        {isExternalAgent(agent) ? (
                          <>外部 Agent · {formatDate(agent.updatedAt)}</>
                        ) : (
                          <>
                            {getRuntimeLabel(agent.runtimeType, runtimeInfos)} ·{' '}
                            {agent.providerId ? `${status} · ${agent.providerId}` : status} ·{' '}
                            {formatDate(agent.updatedAt)}
                          </>
                        )}
                      </div>
                    </div>

                    <ChevronRight size={18} className="text-muted-foreground shrink-0" />
                  </div>
                )
              }),
            )}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (diffDays === 0) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  if (diffDays < 7) {
    return `${diffDays}天前`
  }
  return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' })
}

import { Bot, ChevronRight, Plus, User } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { RuntimeLogo } from '@/components/runtime-logo'
import { Button } from '@/components/ui'
import { type AgentOverview, useAgentStore } from '@/services/agent-store'
import { sortAgentsByOrderAndName } from '@/services/computer-ownership'

function modelSegments(agent: AgentOverview): string[] {
  if (agent.modelKind === 'builtin') return ['内置模型', agent.modelName ?? '默认']
  // Provider 已删时服务端只返回 null 名称；不回显已删行的 name #id。
  const provider = agent.modelProviderName ?? (agent.providerId === null ? null : '模型配置已删除')
  return [provider, agent.modelName].filter((value): value is string => Boolean(value))
}

export function AgentsList() {
  const navigate = useNavigate()
  const myUserId = useOptionalAppRuntime()?.user?.id ?? null
  const overviews = useAgentStore((state) => state.overviews)
  const overviewLoading = useAgentStore((state) => state.overviewLoading)
  const overviewError = useAgentStore((state) => state.overviewError)
  const fetchAgentOverviews = useAgentStore((state) => state.fetchAgentOverviews)

  useEffect(() => {
    void fetchAgentOverviews()
  }, [fetchAgentOverviews])

  const orderedAgents = sortAgentsByOrderAndName(overviews)

  return (
    <PageLayout>
      <PageHeader
        title="智能体"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建智能体"
            onClick={() => navigate('/agents/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {overviewLoading && overviews.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((index) => (
              <div key={index} className="px-4 py-[15px] animate-pulse">
                <div className="h-5 w-40 bg-muted rounded" />
                <div className="mt-2 h-3 w-56 bg-muted rounded" />
              </div>
            ))}
          </div>
        ) : overviewError ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{overviewError}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchAgentOverviews()}>
              重试
            </Button>
          </div>
        ) : overviews.length === 0 ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
              <Bot size={32} />
            </div>
            <p className="text-sm">还没有智能体，点击右上角创建</p>
          </div>
        ) : (
          <div className="divide-y divide-border animate-page-enter">
            {orderedAgents.map((agent) => (
              <div
                role="button"
                aria-label={`打开智能体 ${agent.name}`}
                tabIndex={0}
                key={agent.id}
                onClick={() => navigate(`/agents/${agent.id}`)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    navigate(`/agents/${agent.id}`)
                  }
                }}
                className="w-full flex items-center gap-3 px-4 py-[15px] text-left active:bg-muted/50 transition-colors cursor-pointer"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[17px] leading-6 font-bold text-foreground min-w-0 text-scroll">
                      {agent.name}
                    </span>
                    <RuntimeLogo runtimeType={agent.runtimeType} />
                    {agent.order != null && (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-px text-[11px] leading-4 font-medium text-muted-foreground">
                        顺序 {agent.order}
                      </span>
                    )}
                    {agent.ownerUserId !== null && agent.ownerUserId !== myUserId && (
                      <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-[11px] leading-4 font-medium text-accent-foreground">
                        <User size={12} />
                        {agent.ownerDisplayName ?? `#${agent.ownerUserId}`}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 truncate text-[13px] leading-[19px] text-muted-foreground">
                    <span>{agent.computerName}</span>
                    {modelSegments(agent).map((segment, index) => (
                      <span
                        // biome-ignore lint/suspicious/noArrayIndexKey: 固定顺序的展示片段
                        key={index}
                        className="before:mx-1.5 before:text-input before:content-['·']"
                      >
                        {segment}
                      </span>
                    ))}
                  </div>
                </div>
                <ChevronRight size={18} className="text-muted-foreground/40 shrink-0" />
              </div>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

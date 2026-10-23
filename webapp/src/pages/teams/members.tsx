import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import type { TeamResponse } from '@/lib/schemas/teams-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

export function TeamMembers() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = Number(idParam)
  const navigate = useNavigate()
  const runtime = useAppRuntime()
  const currentUserId = runtime.user?.id
  const [team, setTeam] = useState<TeamResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const [agentPickerOpen, setAgentPickerOpen] = useState(false)
  const users = useUserStore((state) => state.users)
  const agents = useAgentStore((state) => state.agents)
  const overviews = useAgentStore((state) => state.overviews)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const fetchOverviews = useAgentStore((state) => state.fetchAgentOverviews)
  const removeTeam = useTeamStore((state) => state.removeTeam)

  async function load() {
    const client = getClient()
    if (!client) return
    setLoading(true)
    try {
      setTeam(await client.team.get({ id }))
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    void fetchAgents()
    void fetchOverviews()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  async function run(action: () => Promise<unknown>) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await action()
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setPending(false)
    }
  }

  if (loading && !team) {
    return (
      <PageLayout>
        <PageHeader title="成员" backButton={`/teams/${id}`} />
        <p className="py-16 text-center text-sm text-muted-foreground">加载中…</p>
      </PageLayout>
    )
  }
  if (!team) {
    return (
      <PageLayout>
        <PageHeader title="成员" backButton="/teams" />
        <p className="py-16 text-center text-sm text-muted-foreground">{error || '团队不存在'}</p>
      </PageLayout>
    )
  }

  // 有库或任务时服务端会拒绝删除；入口直接禁用并说明原因
  const deleteBlocked = team.repoCount > 0 || team.taskCount > 0
  const deleteBlockedReason = [
    team.repoCount > 0 ? `${team.repoCount} 个代码库` : '',
    team.taskCount > 0 ? `${team.taskCount} 个任务` : '',
  ]
    .filter(Boolean)
    .join('、')

  const memberIds = new Set([team.ownerUserId, ...team.members.map((member) => member.userId)])
  const memberCandidates: PickerItem[] = users
    .filter((user) => user.status === 'active' && !memberIds.has(user.id))
    .map((user) => ({ id: user.id, label: user.displayName, subtitle: user.email }))
  const ownAgents = (overviews.length > 0 ? overviews : agents).filter(
    (agent) =>
      !team.agents.some((item) => item.agentId === agent.id) &&
      ('ownerUserId' in agent ? agent.ownerUserId === currentUserId : true),
  )
  const agentCandidates: PickerItem[] = ownAgents.map((agent) => ({
    id: agent.id,
    label: agent.name,
    subtitle: agent.modelName ?? undefined,
  }))

  return (
    <PageLayout>
      <PageHeader
        title="成员"
        backButton={`/teams/${id}`}
        rightAction={
          team.canGovern ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="添加成员"
              onClick={() => setMemberPickerOpen(true)}
            >
              <Plus size={20} />
            </Button>
          ) : undefined
        }
      />
      <div className="px-4 py-3 space-y-4">
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <div className="overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-[15px] font-medium text-foreground">负责人</span>
            <span className="text-[14px] text-muted-foreground">
              {team.owner?.displayName ?? '未知用户'}
            </span>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-[15px] font-medium text-foreground">成员</span>
            {team.canGovern ? (
              <Button variant="ghost" size="sm" onClick={() => setMemberPickerOpen(true)}>
                添加成员
              </Button>
            ) : null}
          </div>
          {team.members.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">还没有成员</p>
          ) : (
            team.members.map((member) => (
              <div
                key={member.userId}
                className="flex items-center gap-3 border-t border-border px-4 py-3"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] text-foreground">
                    {member.displayName}
                    {member.userId === currentUserId ? '（我）' : ''}
                  </span>
                  <span className="block truncate text-[12px] text-muted-foreground">
                    {member.role === 'maintainer' ? '维护者' : '成员'} · {member.email}
                  </span>
                </span>
                {team.canGovern ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`${member.role === 'maintainer' ? '设为成员' : '设为维护者'} ${member.displayName}`}
                      onClick={() =>
                        void run(async () => {
                          const client = getClient()
                          if (!client) return
                          await client.team.addMember({
                            teamId: id,
                            userId: member.userId,
                            role: member.role === 'maintainer' ? 'member' : 'maintainer',
                          })
                        })
                      }
                    >
                      {member.role === 'maintainer' ? '设为成员' : '设为维护者'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`移除成员 ${member.displayName}`}
                      onClick={() =>
                        void run(async () => {
                          const client = getClient()
                          if (!client) return
                          await client.team.removeMember({ teamId: id, userId: member.userId })
                        })
                      }
                    >
                      <Trash2 size={16} />
                    </Button>
                  </>
                ) : null}
              </div>
            ))
          )}
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex items-center justify-between px-4 py-3">
            <span className="text-[15px] font-medium text-foreground">智能体</span>
            <Button variant="ghost" size="sm" onClick={() => setAgentPickerOpen(true)}>
              添加我的智能体
            </Button>
          </div>
          {team.agents.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">还没有智能体</p>
          ) : (
            team.agents.map((agent) => {
              const mine = agent.ownerUserId === currentUserId
              const canRemove = mine || team.canGovern
              return (
                <div
                  key={agent.agentId}
                  className="flex items-center gap-3 border-t border-border px-4 py-3"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] text-foreground">
                      {agent.name ?? `Agent #${agent.agentId}`}
                      {mine ? '（我的）' : ''}
                    </span>
                    <span className="block truncate text-[12px] text-muted-foreground">
                      {agent.status === 'unavailable' ? '不可用' : '可用'}
                      {agent.ownerStatus === 'disabled' ? ' · 所有者已停用' : ''}
                    </span>
                  </span>
                  {canRemove ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      aria-label={`移除智能体 ${agent.name ?? agent.agentId}`}
                      onClick={() =>
                        void run(async () => {
                          const client = getClient()
                          if (!client) return
                          await client.team.removeAgent({ teamId: id, agentId: agent.agentId })
                        })
                      }
                    >
                      <Trash2 size={16} />
                    </Button>
                  ) : null}
                </div>
              )
            })
          )}
        </div>

        {team.canGovern ? (
          <div className="space-y-2">
            <Button
              variant="outline"
              className="w-full text-destructive"
              disabled={pending || deleteBlocked}
              onClick={() =>
                void run(async () => {
                  await removeTeam(id)
                  navigate('/teams', { replace: true })
                })
              }
            >
              <Trash2 size={16} className="mr-2" />
              删除团队
            </Button>
            {deleteBlocked ? (
              <p className="text-center text-[12px] text-muted-foreground">
                仍有 {deleteBlockedReason}，不能删除
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <PickerModal
        visible={memberPickerOpen}
        title="添加成员"
        items={memberCandidates}
        emptyText="没有可添加的用户"
        onClose={() => setMemberPickerOpen(false)}
        onSelect={(item) => {
          setMemberPickerOpen(false)
          if (typeof item.id !== 'number') return
          const userId = item.id
          void run(async () => {
            const client = getClient()
            if (!client) return
            await client.team.addMember({ teamId: id, userId })
          })
        }}
      />
      <PickerModal
        visible={agentPickerOpen}
        title="添加我的智能体"
        items={agentCandidates}
        emptyText="没有可添加的智能体"
        onClose={() => setAgentPickerOpen(false)}
        onSelect={(item) => {
          setAgentPickerOpen(false)
          if (typeof item.id !== 'number') return
          const agentId = item.id
          void run(async () => {
            const client = getClient()
            if (!client) return
            await client.team.addAgent({ teamId: id, agentId })
          })
        }}
      />
    </PageLayout>
  )
}

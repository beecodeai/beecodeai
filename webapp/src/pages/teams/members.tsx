import { Loader2, Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import type { TeamGiteaAccess, TeamResponse } from '@/lib/schemas/teams-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useUserStore } from '@/services/user-store'

export function TeamMembers() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = Number(idParam)
  const runtime = useAppRuntime()
  const currentUserId = runtime.user?.id
  const [team, setTeam] = useState<TeamResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [memberPickerOpen, setMemberPickerOpen] = useState(false)
  const [agentPickerOpen, setAgentPickerOpen] = useState(false)
  const [giteaAccess, setGiteaAccess] = useState<TeamGiteaAccess | null>(null)
  const [giteaError, setGiteaError] = useState('')
  const [giteaSyncing, setGiteaSyncing] = useState(false)
  const giteaRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 多次读并发时只让最后一次响应写 state，避免慢请求覆盖新状态。
  const teamRequestSeq = useRef(0)
  const giteaRequestSeq = useRef(0)
  const users = useUserStore((state) => state.users)
  const agents = useAgentStore((state) => state.agents)
  const overviews = useAgentStore((state) => state.overviews)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const fetchOverviews = useAgentStore((state) => state.fetchAgentOverviews)

  async function load() {
    const client = getClient()
    if (!client) return
    const seq = ++teamRequestSeq.current
    setLoading(true)
    try {
      const next = await client.team.get({ id })
      if (seq !== teamRequestSeq.current) return
      setTeam(next)
      setError('')
    } catch (cause) {
      if (seq !== teamRequestSeq.current) return
      setError(errorText(cause))
    } finally {
      if (seq === teamRequestSeq.current) setLoading(false)
    }
  }

  async function loadGiteaAccess() {
    const client = getClient()
    if (!client) return
    const seq = ++giteaRequestSeq.current
    try {
      const next = await client.team.giteaAccess({ teamId: id })
      if (seq !== giteaRequestSeq.current) return
      setGiteaAccess(next)
      setGiteaError('')
    } catch (cause) {
      if (seq !== giteaRequestSeq.current) return
      setGiteaError(errorText(cause))
    }
  }

  function refreshGiteaAccessSoon() {
    if (giteaRefreshTimer.current) clearTimeout(giteaRefreshTimer.current)
    giteaRefreshTimer.current = setTimeout(() => {
      giteaRefreshTimer.current = null
      void loadGiteaAccess()
    }, 1000)
  }

  useEffect(() => {
    void load()
    void loadGiteaAccess()
    void fetchAgents()
    void fetchOverviews()
    return () => {
      if (giteaRefreshTimer.current) clearTimeout(giteaRefreshTimer.current)
      teamRequestSeq.current += 1
      giteaRequestSeq.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  async function run(action: () => Promise<unknown>) {
    if (pending) return
    setPending(true)
    setError('')
    try {
      await action()
      await load()
      // Gitea 段独立刷新：不 await，避免 5s 读取阻塞成员 / 智能体操作。
      void loadGiteaAccess()
      refreshGiteaAccessSoon()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setPending(false)
    }
  }

  async function syncGitea() {
    if (giteaSyncing) return
    const client = getClient()
    if (!client) return
    setGiteaSyncing(true)
    setGiteaError('')
    try {
      const result = await client.team.syncGiteaAccess({ teamId: id })
      if (result.error) {
        const message = errorText(result.error)
        setGiteaError(message)
        toast.error(message)
      } else if (result.pendingLogins.length > 0) {
        toast('已更新；' + String(result.pendingLogins.length) + ' 位成员待首次打开')
      } else {
        toast('已更新')
      }
      await loadGiteaAccess()
    } catch (cause) {
      const message = errorText(cause)
      setGiteaError(message)
      toast.error(message)
    } finally {
      setGiteaSyncing(false)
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
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {error ? <p className="px-4 pt-3 text-sm text-destructive">{error}</p> : null}

        <div className="px-4 pb-1 pt-4 text-xs font-medium text-muted-foreground">负责人</div>
        <div className="divide-y divide-border border-y border-border">
          <div className="flex items-center px-4 py-[15px]">
            <span className="flex-1 text-[17px] font-semibold leading-6 text-foreground">
              {team.owner?.displayName ?? '未知用户'}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between px-4 pb-1 pt-5">
          <span className="text-xs font-medium text-muted-foreground">成员</span>
          {team.canGovern ? (
            <Button variant="ghost" size="sm" onClick={() => setMemberPickerOpen(true)}>
              添加成员
            </Button>
          ) : null}
        </div>
        {team.members.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">还没有成员</p>
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {team.members.map((member) => (
              <div key={member.userId} className="flex items-center gap-3 px-4 py-[15px]">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[17px] font-semibold leading-6 text-foreground">
                    {member.displayName}
                    {member.userId === currentUserId ? '（我）' : ''}
                  </span>
                  <span className="mt-1 block truncate text-[13px] leading-[19px] text-muted-foreground">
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
            ))}
          </div>
        )}

        <div className="flex items-center justify-between px-4 pb-1 pt-5">
          <span className="text-xs font-medium text-muted-foreground">智能体</span>
          <Button variant="ghost" size="sm" onClick={() => setAgentPickerOpen(true)}>
            添加我的智能体
          </Button>
        </div>
        {team.agents.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">还没有智能体</p>
        ) : (
          <div className="divide-y divide-border border-y border-border">
            {team.agents.map((agent) => {
              const mine = agent.ownerUserId === currentUserId
              const canRemove = mine || team.canGovern
              return (
                <div key={agent.agentId} className="flex items-center gap-3 px-4 py-[15px]">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[17px] font-semibold leading-6 text-foreground">
                      {agent.name ?? `Agent #${agent.agentId}`}
                      {mine ? '（我的）' : ''}
                    </span>
                    <span className="mt-1 block truncate text-[13px] leading-[19px] text-muted-foreground">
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
            })}
          </div>
        )}

        <div className="flex items-center justify-between px-4 pb-1 pt-5">
          <span className="text-xs font-medium text-muted-foreground">Gitea 访问</span>
        </div>
        <div className="border-y border-border">
          {giteaAccess === null && giteaError ? (
            <p className="px-4 py-4 text-sm text-destructive">{giteaError}</p>
          ) : giteaAccess === null ? (
            <div className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              正在读取…
            </div>
          ) : giteaAccess.state === 'no-builtin-repos' ? (
            <>
              <p className="px-4 py-4 text-sm text-muted-foreground">还没有内置代码库</p>
              <p className="px-4 pb-4 text-[13px] leading-5 text-muted-foreground">
                添加一个「内置 Git」代码库后，这里会显示成员的访问状态。
              </p>
              {giteaAccess.syncError ? (
                <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">
                  上次同步失败：{giteaAccess.syncError}
                </p>
              ) : null}
              {giteaAccess.syncError ? (
                team.canGovern ? (
                  <div className="px-4 pb-4">
                    <Button
                      variant="outline"
                      size="lg"
                      className="w-full"
                      disabled={giteaSyncing}
                      onClick={() => void syncGitea()}
                    >
                      {giteaSyncing ? '更新中…' : '重试'}
                    </Button>
                  </div>
                ) : (
                  <p className="px-4 pb-4 text-[13px] leading-5 text-muted-foreground">
                    联系团队负责人重试。
                  </p>
                )
              ) : null}
            </>
          ) : giteaAccess.state === 'unavailable' ? (
            <>
              <div className="flex items-center px-4 py-[15px] text-[16px]">
                <span className="flex-1">暂时无法读取</span>
              </div>
              <p className="px-4 pb-3 text-[13px] leading-5 text-muted-foreground">
                {giteaAccess.message ??
                  '连接 Gitea 失败，请检查地址与网络后重试。其他内容不受影响。'}
              </p>
              {giteaAccess.syncError ? (
                <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">
                  上次同步失败：{giteaAccess.syncError}
                </p>
              ) : null}
              <div className="px-4 pb-4">
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full"
                  onClick={() => void loadGiteaAccess()}
                >
                  重试
                </Button>
              </div>
            </>
          ) : giteaAccess.state === 'not-configured' ? (
            <>
              <div className="flex items-center px-4 py-[15px] text-[16px]">
                <span className="flex-1">暂未开通</span>
              </div>
              <p className="px-4 pb-4 text-[13px] leading-5 text-muted-foreground">
                {giteaAccess.message ?? '内置 Git 还没有配置完成，请联系管理员。'}
              </p>
            </>
          ) : giteaAccess.state === 'not-enabled' ? (
            <>
              <div className="flex items-center px-4 py-[15px] text-[16px]">
                <span className="flex-1">暂未开通</span>
              </div>
              <p className="px-4 pb-3 text-[13px] leading-5 text-muted-foreground">
                更新访问权限后，团队成员可以访问这个团队的内置 Git 代码库。
              </p>
              {giteaAccess.syncError ? (
                <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">
                  上次同步失败：{giteaAccess.syncError}
                </p>
              ) : null}
              {team.canGovern ? (
                <div className="px-4 pb-4">
                  <Button
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={giteaSyncing}
                    onClick={() => void syncGitea()}
                  >
                    {giteaSyncing ? '更新中…' : '更新访问权限'}
                  </Button>
                </div>
              ) : (
                <p className="px-4 pb-4 text-[13px] leading-5 text-muted-foreground">
                  联系团队负责人更新访问权限。
                </p>
              )}
            </>
          ) : (
            <>
              <div className="flex items-center px-4 py-[15px] text-[16px]">
                <span className="flex-1">已开通</span>
                <span className="text-[15px] font-semibold">
                  {giteaAccess.enabledCount} 人 · 可读写
                </span>
              </div>
              <div className="flex items-center px-4 py-[15px] text-[16px]">
                <span className="flex-1">待首次打开</span>
                <span className="text-[15px] font-semibold">
                  {giteaAccess.pendingLogins.length} 人
                </span>
              </div>
              {giteaAccess.pendingLogins.length > 0 ? (
                <p className="px-4 pb-3 text-[13px] leading-5 text-foreground">
                  {giteaAccess.pendingLogins.map((item) => item.name).join('、')}
                </p>
              ) : null}
              {giteaAccess.unsyncedCount > 0 ? (
                <div className="flex items-center px-4 py-[15px] text-[16px]">
                  <span className="flex-1">待同步</span>
                  <span className="text-[15px] font-semibold">{giteaAccess.unsyncedCount} 人</span>
                </div>
              ) : null}
              <p className="px-4 pb-2 text-[13px] leading-5 text-muted-foreground">
                打开 Gitea
                并完成首次注册/登录后会自动加入；若首次打开停在注册页，完成注册后再关闭页面。团队负责人也可以手动更新。
              </p>
              <p className="px-4 pb-3 text-[13px] leading-5 text-muted-foreground">
                从电脑浏览器首次打开时可能不会自动加入，第二次打开或点「更新访问权限」后生效。
              </p>
              {giteaAccess.syncError ? (
                <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">
                  上次同步失败：{giteaAccess.syncError}
                </p>
              ) : null}
              {team.canGovern ? (
                <div className="px-4 pb-4">
                  <Button
                    variant="primary"
                    size="lg"
                    className="w-full"
                    disabled={giteaSyncing}
                    onClick={() => void syncGitea()}
                  >
                    {giteaSyncing ? '更新中…' : '更新访问权限'}
                  </Button>
                </div>
              ) : (
                <p className="px-4 pb-4 text-[13px] leading-5 text-muted-foreground">
                  联系团队负责人更新访问权限。
                </p>
              )}
            </>
          )}
          {giteaAccess !== null && giteaError ? (
            <p className="px-4 pb-4 pt-3 text-[13px] leading-5 text-destructive">{giteaError}</p>
          ) : null}
        </div>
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

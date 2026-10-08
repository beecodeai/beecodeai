/**
 * RepoMembers — 代码库成员页
 *
 * 负责人 / 用户 / 智能体 三段 + 已失效坏引用；增删入口。
 * 无头像：全部为文字行。计数与 repo/list 同口径（用户=repoMembers 全部行，智能体=active）。
 */

import { AlertCircle, Bot, Plus, Trash2, UserCog, Users } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import type { PickerItem } from '@/components/picker-modal'
import {
  AddChooserSheet,
  AgentPickerSheet,
  MemberPickerSheet,
  OwnerPickerSheet,
  RemoveConfirmSheet,
} from '@/components/repos/repo-member-sheets'
import { Button, Skeleton } from '@/components/ui'
import { useUserCardStore } from '@/components/user-card/user-card-store'
import type { RepoAgent, RepoAgentStatus, RepoMember, RepoOwner } from '@/lib/schemas/repos-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { isEligibleAgent, useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useUserStore } from '@/services/user-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useRepoMembers } from './use-repo-members'

type SheetState =
  | { kind: 'add' }
  | { kind: 'addMember' }
  | { kind: 'addAgent' }
  | { kind: 'owner' }
  | { kind: 'removeMember'; userId: number; name: string }
  | { kind: 'removeAgent'; agentId: number; name: string }

function memberErrorText(cause: unknown): string {
  if (isSdkError(cause) && cause.code === 'ObjectAlreadyExists') {
    return errorText(cause, '该成员已在代码库中')
  }
  return errorText(cause)
}

export function RepoMembers() {
  const { id: idParam } = useParams<{ id?: string }>()
  const repoId = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const controller = useRepoMembers(repoId)
  const users = useUserStore((state) => state.users)
  const computers = useComputerStore((state) => state.computers)
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const eligibleAgents = useMemo(() => {
    const liveComputerIds = new Set(computers.map((computer) => computer.id))
    return agents.filter((agent) => isEligibleAgent(agent, liveComputerIds))
  }, [agents, computers])
  // 与任务详情/任务表单一致：进入页面拉一次，避免依赖启动缓存。
  useEffect(() => {
    void fetchAgents()
  }, [fetchAgents])
  const appRuntime = useOptionalAppRuntime()
  const myUserId = appRuntime?.user?.id ?? null
  const isSuperAdmin = appRuntime?.user?.isSuperAdmin === true

  const [sheet, setSheet] = useState<SheetState | null>(null)
  const [selectedUserIds, setSelectedUserIds] = useState<number[]>([])

  const emailOf = (userId: number) => users.find((user) => user.id === userId)?.email ?? null
  const computerName = (agent: RepoAgent) =>
    computers.find((computer) => computer.id === agent.computerId)?.name ?? '已删除电脑'

  const memberIdSet = useMemo(
    () => new Set(controller.members.map((member) => member.userId)),
    [controller.members],
  )
  const repoAgentIdSet = useMemo(
    () => new Set(controller.agents.map((agent) => agent.agentId)),
    [controller.agents],
  )

  const memberItems: PickerItem[] = useMemo(
    () =>
      users.map((user) => {
        const member = memberIdSet.has(user.id)
        const subtitle = [user.email, !member && user.status === 'disabled' ? '已停用' : null]
          .filter(Boolean)
          .join(' · ')
        return {
          id: user.id,
          label: user.displayName,
          subtitle,
          disabled: member,
          disabledDescription: '已在代码库中',
        }
      }),
    [users, memberIdSet],
  )

  // 只能把自己拥有的 Agent 加入代码库（超管不受限）；服务端同样只允许 owner==actor。
  const agentItems: PickerItem[] = useMemo(
    () =>
      eligibleAgents
        .filter((agent) => {
          if (isSuperAdmin) return true
          const computer = computers.find((item) => item.id === agent.computerId)
          return computer?.ownerUserId != null && computer.ownerUserId === myUserId
        })
        .map((agent) => {
          const computer = computers.find((item) => item.id === agent.computerId)
          const available = computer !== undefined && computer.deletedAt === null
          const member = repoAgentIdSet.has(agent.id)
          return {
            id: agent.id,
            label: agent.name,
            subtitle: computer ? computer.name : '电脑不可用',
            disabled: member || !available,
            disabledDescription: member ? '已在代码库中' : '电脑不可用',
          }
        }),
    [eligibleAgents, computers, repoAgentIdSet, isSuperAdmin, myUserId],
  )

  const ownerItems: PickerItem[] = useMemo(
    () =>
      users.map((user) => ({
        id: user.id,
        label: user.displayName,
        subtitle: [user.email, user.status === 'disabled' ? '已停用' : null]
          .filter(Boolean)
          .join(' · '),
      })),
    [users],
  )

  const ownerSubtitle = (owner: RepoOwner): string => {
    if (owner.displayName === null) return '用户已不存在'
    return [emailOf(owner.userId), owner.status === 'disabled' ? '已停用' : null]
      .filter(Boolean)
      .join(' · ')
  }

  const memberSubtitle = (member: RepoMember): string =>
    [
      emailOf(member.userId),
      member.role === 'maintainer' ? '维护者' : null,
      member.status === 'disabled' ? '已停用' : null,
    ]
      .filter(Boolean)
      .join(' · ')

  const handleAddMembers = async () => {
    try {
      await controller.addMembers(selectedUserIds)
      setSelectedUserIds([])
      setSheet(null)
    } catch (cause) {
      toast.error(memberErrorText(cause))
      setSelectedUserIds([])
    }
  }

  const handleAddAgent = async (agentId: number) => {
    try {
      await controller.addAgent(agentId)
    } catch (cause) {
      toast.error(memberErrorText(cause))
    }
  }

  const handleOwner = async (userId: number) => {
    try {
      await controller.updateOwner(userId)
    } catch (cause) {
      toast.error(memberErrorText(cause))
    }
  }

  const handleRemove = async () => {
    if (sheet?.kind === 'removeMember') {
      try {
        await controller.removeMember(sheet.userId)
        setSheet(null)
      } catch (cause) {
        toast.error(memberErrorText(cause))
      }
    } else if (sheet?.kind === 'removeAgent') {
      try {
        await controller.removeAgent(sheet.agentId)
        setSheet(null)
      } catch (cause) {
        toast.error(memberErrorText(cause))
      }
    }
  }

  if (repoId === undefined) {
    return (
      <PageLayout>
        <PageHeader title="成员" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="text-sm text-muted-foreground">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回代码库列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  const activeAgents = controller.agents.filter((agent) => agent.status === 'active')
  const badAgents = controller.agents.filter((agent) => agent.status !== 'active')
  const removingTarget =
    (sheet?.kind === 'removeMember' &&
      controller.pending?.kind === 'removeMember' &&
      controller.pending.id === sheet.userId) ||
    (sheet?.kind === 'removeAgent' &&
      controller.pending?.kind === 'removeAgent' &&
      controller.pending.id === sheet.agentId)

  const renderAgentRow = (agent: RepoAgent) => {
    const unknown = agent.status === 'unknown'
    const removing =
      controller.pending?.kind === 'removeAgent' && controller.pending.id === agent.agentId
    return (
      <Row
        key={agent.agentId}
        name={unknown ? '未知智能体（已删除）' : (agent.name ?? `智能体 #${agent.agentId}`)}
        subtitle={unknown ? `ID: ${agent.agentId}` : computerName(agent)}
        badge={<AgentStatusBadge status={agent.status} ownerStatus={agent.ownerStatus} />}
        action={
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-destructive"
            disabled={controller.busy}
            onClick={() =>
              setSheet({
                kind: 'removeAgent',
                agentId: agent.agentId,
                name: unknown
                  ? `未知智能体（ID: ${agent.agentId}）`
                  : (agent.name ?? `智能体 #${agent.agentId}`),
              })
            }
          >
            <Trash2 size={14} className="mr-1" />
            {removing ? '移除中…' : '移除'}
          </Button>
        }
      />
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title="成员"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="添加成员或智能体"
            onClick={() => setSheet({ kind: 'add' })}
          >
            <Plus size={20} />
          </Button>
        }
      />

      <div
        data-testid="repo-members-content"
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {controller.repoName && (
          <p className="px-4 pt-3 text-xs text-muted-foreground">代码库：{controller.repoName}</p>
        )}

        {controller.loading && !controller.loaded ? (
          <MemberSkeleton />
        ) : controller.error && !controller.loaded ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <p className="text-sm">{controller.error}</p>
            <Button variant="ghost" size="sm" onClick={() => void controller.reload()}>
              重试
            </Button>
          </div>
        ) : (
          <>
            {controller.error && (
              <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                <span className="flex-1">{controller.error}</span>
                <button
                  type="button"
                  className="shrink-0 font-medium"
                  onClick={() => void controller.reload()}
                >
                  重试
                </button>
              </div>
            )}

            <div className="mt-2">
              <Subhead icon={Users} label="负责人" />
              <div className="bg-background">
                {controller.owner ? (
                  <Row
                    name={controller.owner.displayName ?? '未知用户'}
                    subtitle={ownerSubtitle(controller.owner)}
                    onNameClick={() => useUserCardStore.getState().open(controller.owner!.userId)}
                    action={
                      <Button
                        variant="ghost"
                        size="sm"
                        className="shrink-0 text-primary"
                        disabled={controller.busy}
                        onClick={() => setSheet({ kind: 'owner' })}
                      >
                        <UserCog size={14} className="mr-1" />
                        更换
                      </Button>
                    }
                  />
                ) : (
                  <Row
                    name="未设置"
                    muted
                    action={
                      <Button
                        variant="ghost"
                        size="sm"
                        className="shrink-0 text-primary"
                        disabled={controller.busy}
                        onClick={() => setSheet({ kind: 'owner' })}
                      >
                        <UserCog size={14} className="mr-1" />
                        设置
                      </Button>
                    }
                  />
                )}
              </div>
            </div>

            <div className="mt-4">
              <Subhead icon={Users} label={`用户（${controller.members.length}）`} />
              {controller.members.length === 0 ? (
                <EmptyRow text="暂未添加用户" />
              ) : (
                <div className="bg-background">
                  {controller.members.map((member) => {
                    const removing =
                      controller.pending?.kind === 'removeMember' &&
                      controller.pending.id === member.userId
                    return (
                      <Row
                        key={member.userId}
                        name={member.displayName}
                        subtitle={memberSubtitle(member)}
                        onNameClick={() => useUserCardStore.getState().open(member.userId)}
                        action={
                          <Button
                            variant="ghost"
                            size="sm"
                            className="shrink-0 text-destructive"
                            disabled={controller.busy}
                            onClick={() =>
                              setSheet({
                                kind: 'removeMember',
                                userId: member.userId,
                                name: member.displayName,
                              })
                            }
                          >
                            <Trash2 size={14} className="mr-1" />
                            {removing ? '移除中…' : '移除'}
                          </Button>
                        }
                      />
                    )
                  })}
                </div>
              )}
            </div>

            <div className="mt-4">
              <Subhead icon={Bot} label={`智能体（${activeAgents.length}）`} />
              {controller.agents.length === 0 ? (
                <EmptyRow text="暂未添加智能体" />
              ) : activeAgents.length === 0 ? (
                <EmptyRow text="暂无可用智能体" />
              ) : (
                <div className="bg-background">{activeAgents.map(renderAgentRow)}</div>
              )}
            </div>

            {badAgents.length > 0 && (
              <div className="mt-4">
                <Subhead icon={AlertCircle} label={`已失效（${badAgents.length}）`} />
                <div className="bg-background">{badAgents.map(renderAgentRow)}</div>
              </div>
            )}
          </>
        )}
      </div>

      <AddChooserSheet
        visible={sheet?.kind === 'add'}
        onPickMember={() => setSheet({ kind: 'addMember' })}
        onPickAgent={() => setSheet({ kind: 'addAgent' })}
        onClose={() => setSheet(null)}
      />
      <MemberPickerSheet
        visible={sheet?.kind === 'addMember'}
        items={memberItems}
        selectedIds={selectedUserIds}
        submitting={controller.adding}
        onToggle={(userId) =>
          setSelectedUserIds((ids) =>
            ids.includes(userId) ? ids.filter((id) => id !== userId) : [...ids, userId],
          )
        }
        onConfirm={() => void handleAddMembers()}
        onClose={() => {
          setSelectedUserIds([])
          setSheet(null)
        }}
      />
      <AgentPickerSheet
        visible={sheet?.kind === 'addAgent'}
        items={agentItems}
        onSelect={(agentId) => void handleAddAgent(agentId)}
        onClose={() => setSheet(null)}
      />
      <OwnerPickerSheet
        visible={sheet?.kind === 'owner'}
        items={ownerItems}
        selectedId={controller.owner?.userId ?? null}
        onSelect={(userId) => void handleOwner(userId)}
        onClose={() => setSheet(null)}
      />
      <RemoveConfirmSheet
        visible={sheet?.kind === 'removeMember' || sheet?.kind === 'removeAgent'}
        title={
          sheet?.kind === 'removeMember'
            ? sheet.name
            : sheet?.kind === 'removeAgent'
              ? sheet.name
              : ''
        }
        submitting={Boolean(removingTarget)}
        onConfirm={() => void handleRemove()}
        onClose={() => setSheet(null)}
      />
    </PageLayout>
  )
}

function Subhead({ icon: Icon, label }: { icon: React.ElementType; label: string }) {
  return (
    <div className="flex items-center gap-1.5 px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">
      <Icon size={14} className="shrink-0" />
      <span>{label}</span>
    </div>
  )
}

function EmptyRow({ text }: { text: string }) {
  return (
    <div className="bg-background px-4 py-6 text-center text-sm text-muted-foreground">{text}</div>
  )
}

function Row({
  name,
  subtitle,
  badge,
  action,
  muted,
  onNameClick,
}: {
  name: string
  subtitle?: string
  badge?: React.ReactNode
  action?: React.ReactNode
  muted?: boolean
  onNameClick?: () => void
}) {
  return (
    <div className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-0">
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            'text-scroll text-[17px]',
            muted ? 'text-muted-foreground' : 'font-medium text-foreground',
          )}
        >
          {onNameClick ? (
            <button
              type="button"
              onClick={onNameClick}
              className="block max-w-full text-scroll text-left active:opacity-70"
            >
              {name}
            </button>
          ) : (
            name
          )}
        </div>
        {subtitle && (
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</div>
        )}
      </div>
      {badge}
      {action}
    </div>
  )
}

function AgentStatusBadge({
  status,
  ownerStatus,
}: {
  status: RepoAgentStatus
  ownerStatus?: 'active' | 'disabled'
}) {
  if (ownerStatus === 'disabled') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
        <AlertCircle size={12} />
        已停用
      </span>
    )
  }
  if (status === 'active') {
    return (
      <span className="shrink-0 rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-600">
        可用
      </span>
    )
  }
  if (status === 'unavailable') {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs text-amber-600">
        <AlertCircle size={12} />
        电脑不可用
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
      <AlertCircle size={12} />
      未知
    </span>
  )
}

function MemberSkeleton() {
  return (
    <div className="mt-2 bg-background">
      {[0, 1, 2].map((index) => (
        <div key={index} className="border-b border-border px-4 py-3 last:border-0">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="mt-2 h-3 w-40" />
        </div>
      ))}
    </div>
  )
}

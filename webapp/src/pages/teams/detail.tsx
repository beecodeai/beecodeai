import { Brain, ChevronRight, Key, Loader2, LogOut, Plus, Trash2, Users } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { RepoTypeIcon, TYPE_ICON_COLOR } from '@/components/repo-type-icon'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormCard,
  FormField,
  Input,
  Textarea,
} from '@/components/ui'
import { canGovernTeam } from '@/lib/permissions'
import { repoSourceLabel } from '@/lib/repo-source'
import type { TeamResponse } from '@/lib/schemas/teams-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useCredentialStore } from '@/services/credential-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

type TeamRowProps = {
  icon: typeof Users
  label: string
  value: string
  onClick: () => void
}

function TeamRow({ icon: Icon, label, value, onClick }: TeamRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
    >
      <Icon size={18} className="shrink-0 text-muted-foreground" />
      <span className="flex-1 text-[16px] text-foreground">{label}</span>
      <span className="shrink-0 text-[13px] text-muted-foreground">{value}</span>
      <ChevronRight size={16} className="shrink-0 text-muted-foreground/50" />
    </button>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
      <span className="text-[15px] text-muted-foreground">{label}</span>
      <span className="ml-auto min-w-0 truncate text-[15px] text-foreground">{value}</span>
    </div>
  )
}

export function TeamDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = Number(idParam)
  const navigate = useNavigate()
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const [team, setTeam] = useState<TeamResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [ownerUserId, setOwnerUserId] = useState<number | null>(null)
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [exitOpen, setExitOpen] = useState(false)
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const updateTeam = useTeamStore((state) => state.updateTeam)
  const removeTeam = useTeamStore((state) => state.removeTeam)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const users = useUserStore((state) => state.users)
  const fetchUsers = useUserStore((state) => state.fetchUsers)
  const credentials = useCredentialStore((state) => state.credentials)
  const credentialsLoaded = useCredentialStore((state) => state.loaded)
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)

  const applyTeam = useCallback((next: TeamResponse) => {
    setTeam(next)
    setName(next.name)
    setDescription(next.description ?? '')
    setOwnerUserId(next.ownerUserId)
  }, [])

  useEffect(() => {
    const client = getClient()
    if (!client || !Number.isFinite(id)) return
    let cancelled = false
    setLoading(true)
    void client.team
      .get({ id })
      .then((response) => {
        if (!cancelled) applyTeam(response)
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void fetchRepos()
    void fetchUsers()
    if (!credentialsLoaded) void fetchCredentials()
    return () => {
      cancelled = true
    }
  }, [id, applyTeam, fetchRepos, fetchUsers, fetchCredentials, credentialsLoaded])

  const teamRepos = repos.filter((repo) => repo.teamId === id)
  const credentialCount = credentials.filter(
    (item) => item.scope === 'team' && item.teamId === id && !item.frozen,
  ).length
  const deleteBlocked = team !== null && team.repoCount > 0
  const deleteBlockedReason = team ? String(team.repoCount) + ' 个代码库' : ''
  const ownerName = team?.owner?.displayName ?? team?.owner?.account ?? (team ? '未知用户' : '—')
  const selectedOwnerName = users.find((user) => user.id === ownerUserId)?.displayName ?? ownerName
  const canGovern = team !== null && canGovernTeam(team, runtime?.user ?? null)
  const dirty =
    team !== null &&
    (name.trim() !== team.name ||
      description !== (team.description ?? '') ||
      (ownerUserId !== null && ownerUserId !== team.ownerUserId))
  const canSave = canGovern && dirty && name.trim().length > 0 && !saving

  async function save() {
    if (!team || !canSave || ownerUserId === null) return
    setSaving(true)
    setError('')
    try {
      await updateTeam(team.id, {
        name: name.trim(),
        description: description.trim() || null,
        ownerUserId,
      })
      const fresh = await getClient()?.team.get({ id: team.id })
      if (fresh) applyTeam(fresh)
      void fetchTeams()
      toast('已保存')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!team || deleting || deleteBlocked) return
    setDeleting(true)
    setError('')
    try {
      const result = await removeTeam(team.id)
      if (result.giteaSyncError) {
        const next = runtime?.user?.isSuperAdmin
          ? '可在 Git 配置 → 同步失败中重试。'
          : '请联系管理员在 Git 配置 → 同步失败中处理。'
        toast.error('团队已删除，但 Gitea 同步未完成；' + next)
      }
      navigate('/teams', { replace: true })
    } catch (cause) {
      setError(errorText(cause))
      setDeleting(false)
    }
  }

  async function handleExit() {
    if (!team || removing || currentUserId === undefined) return
    const client = getClient()
    if (!client) return
    setRemoving(true)
    setError('')
    try {
      await client.team.removeMember({ teamId: team.id, userId: currentUserId })
      await fetchTeams()
      navigate('/teams', { replace: true })
    } catch (cause) {
      setError(errorText(cause))
      setRemoving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title={team?.name ?? '团队'} backButton="/teams" />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-muted-foreground" />
          </div>
        ) : !team ? (
          <p className="py-16 text-center text-sm text-muted-foreground">{error || '团队不存在'}</p>
        ) : (
          <div>
            {error ? <p className="px-4 pt-3 text-sm text-destructive">{error}</p> : null}

            <FormCard className="mt-4">
              {canGovern ? (
                <>
                  <FormField label="名称" required>
                    <Input
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      maxLength={80}
                    />
                  </FormField>
                  <FormField label="描述">
                    <Textarea
                      value={description}
                      onChange={(event) => setDescription(event.target.value)}
                      placeholder="团队用途（可选）"
                      autoHeight
                    />
                  </FormField>
                  <FormField label="负责人">
                    <button
                      type="button"
                      className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input bg-background px-3 text-left text-[15px]"
                      onClick={() => setOwnerPickerOpen(true)}
                    >
                      <span className="truncate">{selectedOwnerName}</span>
                      <span className="text-muted-foreground">›</span>
                    </button>
                  </FormField>
                  <div className="px-4 pb-4 pt-1">
                    <Button
                      variant="primary"
                      size="lg"
                      className="w-full"
                      disabled={!canSave}
                      onClick={() => void save()}
                    >
                      {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                      保存
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <InfoRow label="名称" value={team.name} />
                  <InfoRow label="描述" value={team.description ?? '暂无描述'} />
                  <InfoRow label="负责人" value={ownerName} />
                </>
              )}
            </FormCard>

            <div className="px-4 pb-1 pt-5 text-[13px] font-semibold text-muted-foreground">
              关联
            </div>
            <FormCard>
              <TeamRow
                icon={Users}
                label="成员"
                value={
                  String(team.memberCount) + ' 位用户 · ' + String(team.agents.length) + ' 个智能体'
                }
                onClick={() => navigate('/teams/' + String(id) + '/members')}
              />
              <div className="mx-4 h-px bg-border" />
              <TeamRow
                icon={Key}
                label="凭证"
                value={credentialsLoaded ? String(credentialCount) + ' 个可用凭证' : '—'}
                onClick={() => navigate('/credentials?team=' + String(id))}
              />
              <div className="mx-4 h-px bg-border" />
              <TeamRow
                icon={Brain}
                label="记忆"
                value={String(team.memoryCount)}
                onClick={() => navigate('/teams/' + String(id) + '/memories')}
              />
            </FormCard>

            <div className="flex items-center justify-between px-4 pb-1 pt-5">
              <span className="text-[13px] font-semibold text-muted-foreground">代码库</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => navigate('/repos/create?team=' + String(id))}
              >
                <Plus size={16} />
                添加代码库
              </Button>
            </div>
            {teamRepos.length === 0 ? (
              <p className="px-4 py-4 text-sm text-muted-foreground">
                这个团队还没有代码库；可以直接添加一个。
              </p>
            ) : (
              <div className="divide-y divide-border">
                {teamRepos.map((repo) => (
                  <button
                    type="button"
                    key={repo.id}
                    onClick={() => navigate('/repos/' + String(repo.id))}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/50"
                  >
                    <span className="shrink-0" style={{ color: TYPE_ICON_COLOR[repo.repoType] }}>
                      <RepoTypeIcon type={repo.repoType} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate text-[17px] leading-6 text-foreground">
                          {repo.name}
                        </span>
                        {repo.archivedAt !== null && (
                          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                            已归档
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-[13px] leading-[19px] text-muted-foreground">
                        {repoSourceLabel(repo)}
                      </span>
                    </span>
                    <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
                  </button>
                ))}
              </div>
            )}

            <div className="px-4 pb-6 pt-5">
              {canGovern ? (
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full border-destructive/30 text-destructive"
                  onClick={() => setDeleteOpen(true)}
                  disabled={deleting}
                >
                  <Trash2 size={16} className="mr-1.5" />
                  删除团队
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full border-destructive/30 text-destructive"
                  onClick={() => setExitOpen(true)}
                  disabled={removing}
                >
                  <LogOut size={16} className="mr-1.5" />
                  退出团队
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      <PickerModal
        visible={ownerPickerOpen}
        title="选择负责人"
        items={users
          .filter((user) => user.status === 'active')
          .map(
            (user) =>
              ({ id: user.id, label: user.displayName ?? user.account }) satisfies PickerItem,
          )}
        selectedId={ownerUserId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setOwnerUserId(item.id)
          setOwnerPickerOpen(false)
        }}
        onClose={() => setOwnerPickerOpen(false)}
        searchable
        searchPlaceholder="搜索用户"
        emptyText="没有可选的用户"
      />

      <Drawer open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>删除团队「{team?.name ?? ''}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              删除后无法恢复。团队下有代码库时不能删除。
            </DrawerDescription>
          </DrawerHeader>
          {deleteBlocked ? (
            <p className="px-4 pb-2 text-sm text-muted-foreground">
              仍有 {deleteBlockedReason}，不能删除；请先迁移或处理。
            </p>
          ) : null}
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              disabled={deleting || deleteBlocked}
              onClick={() => void handleDelete()}
            >
              {deleting ? '删除中…' : '删除团队'}
            </Button>
            <Button variant="outline" size="lg" onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={exitOpen} onOpenChange={setExitOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>退出团队「{team?.name ?? ''}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              退出后你将失去该团队代码库、任务、凭证和记忆的访问权；可以请负责人重新邀请。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              disabled={removing}
              onClick={() => void handleExit()}
            >
              {removing ? '退出中…' : '退出团队'}
            </Button>
            <Button variant="outline" size="lg" onClick={() => setExitOpen(false)}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}

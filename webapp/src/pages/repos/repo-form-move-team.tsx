/**
 * 更换归属团队：入口校验、目标团队选择、确认弹层、负责人冲突弹层。
 *
 * 迁移本身是 repo/update 的 teamId 变更；服务端在目标团队缺少开放任务负责人时
 * 返回 TaskOwnerNotInTeam，这里解析并展示冲突清单，不产生迁移。
 */
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { canGovernTeam, type PermissionUser } from '@/lib/permissions'
import { errorText } from '@/lib/sdk'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import type { TeamConfig } from '@/services/team-store'
import { useTeamStore } from '@/services/team-store'
import { type OwnerConflict, parseOwnerConflict } from './repo-form-shared'

interface UseRepoMoveTeamOptions {
  repo: RepoConfig | undefined
  teams: TeamConfig[]
  user: PermissionUser | null
  basicDirty: boolean
  workspaceDirty: boolean
  ownerConflict: OwnerConflict | null
  onOwnerConflict: (conflict: OwnerConflict) => void
  onClearOwnerConflict: () => void
  onSynced: (next: RepoConfig | undefined) => void
}

/** 更换归属团队的入口、三段弹层与提交；状态只在更换团队范围内读写。 */
export function useRepoMoveTeam({
  repo,
  teams,
  user,
  basicDirty,
  workspaceDirty,
  ownerConflict,
  onOwnerConflict,
  onClearOwnerConflict,
  onSynced,
}: UseRepoMoveTeamOptions) {
  const updateRepo = useRepoStore((state) => state.updateRepo)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const navigate = useNavigate()

  const [movePickerOpen, setMovePickerOpen] = useState(false)
  const [moveConfirmOpen, setMoveConfirmOpen] = useState(false)
  const [moveTargetId, setMoveTargetId] = useState<number | null>(null)
  const [moveError, setMoveError] = useState('')
  const [moving, setMoving] = useState(false)

  const moveTargetName = teams.find((team) => team.id === moveTargetId)?.name ?? '目标团队'

  function openMovePicker() {
    if (!repo) return
    if (basicDirty || workspaceDirty) {
      toast.info('先保存当前修改，再更换归属团队')
      return
    }
    setMoveError('')
    setMoveTargetId(null)
    setMovePickerOpen(true)
  }

  async function commitMove() {
    if (!repo || moveTargetId === null) return
    setMoving(true)
    setMoveError('')
    try {
      const response = await updateRepo(repo.id, { teamId: moveTargetId })
      onSynced(useRepoStore.getState().getRepo(repo.id))
      void fetchTeams()
      if (response.giteaSyncError) {
        toast.error('已迁移，但 Gitea 同步失败；详情里可重试')
        setMoveConfirmOpen(false)
        setMoveTargetId(null)
        return
      }
      const parts = [
        '已迁移到「' + moveTargetName + '」，含 ' + response.movedTaskCount + ' 个任务',
      ]
      if (response.activeSessionCount > 0) parts.push(response.activeSessionCount + ' 个运行中对话')
      if (response.detachedAgentCount > 0)
        parts.push(response.detachedAgentCount + ' 位成员的智能体不在新团队')
      toast.success(parts.join('；'))
      setMoveConfirmOpen(false)
      setMoveTargetId(null)
    } catch (e) {
      const conflict = parseOwnerConflict(e)
      if (conflict) {
        setMoveConfirmOpen(false)
        onOwnerConflict(conflict)
        return
      }
      setMoveError(errorText(e))
    } finally {
      setMoving(false)
    }
  }

  const movePicker = (
    <PickerModal
      visible={movePickerOpen}
      title="更换归属团队"
      items={teams
        .filter((team) => team.id !== repo?.teamId && canGovernTeam(team, user))
        .map((team) => ({ id: team.id, label: team.name }) satisfies PickerItem)}
      emptyText="没有其他可管理的团队"
      selectedId={moveTargetId}
      onSelect={(item) => {
        if (typeof item.id !== 'number') return
        setMoveTargetId(item.id)
        setMovePickerOpen(false)
        setMoveError('')
        setMoveConfirmOpen(true)
      }}
      onClose={() => setMovePickerOpen(false)}
    />
  )

  const moveConfirmModal = repo ? (
    <Modal
      open={moveConfirmOpen}
      onOpenChange={setMoveConfirmOpen}
      variant="confirm"
      busy={moving}
      title="更换归属团队"
      description={`会把「${repo.name}」和它全部任务（含已关闭）迁移到「${moveTargetName}」。目标团队需重新添加智能体；已分配智能体若其负责人不在目标团队将失去访问。`}
      headerExtra={
        moveError ? (
          <div className="mt-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            {moveError}
          </div>
        ) : undefined
      }
      footer={
        <>
          <Button variant="primary" size="lg" disabled={moving} onClick={() => void commitMove()}>
            {moving ? '更换中…' : '确认更换'}
          </Button>
          <Button
            variant="outline"
            size="lg"
            disabled={moving}
            onClick={() => setMoveConfirmOpen(false)}
          >
            取消
          </Button>
        </>
      }
    />
  ) : null

  const ownerConflictModal = (
    <Modal
      open={ownerConflict !== null}
      onOpenChange={(open) => !open && onClearOwnerConflict()}
      variant="confirm"
      title="无法更换归属团队"
      description="以下开放任务的负责人不在目标团队。请先把负责人加入团队，或转交负责人后再改归属。"
      footer={
        <>
          <Button
            variant="primary"
            size="lg"
            onClick={() => {
              if (!ownerConflict) return
              onClearOwnerConflict()
              navigate(`/teams/${ownerConflict.teamId}/members`)
            }}
          >
            去团队成员页
          </Button>
          <Button variant="outline" size="lg" onClick={onClearOwnerConflict}>
            取消
          </Button>
        </>
      }
    >
      <div className="pt-4">
        {(ownerConflict?.tasks ?? []).map((task) => (
          <div
            key={task.id}
            className="flex items-start gap-3 border-b border-border py-2.5 last:border-b-0"
          >
            <span className="min-w-0 flex-1 text-[14px] text-foreground">{task.title}</span>
            <span className="shrink-0 text-[12px] text-muted-foreground">
              {task.ownerDisplayName}
            </span>
          </div>
        ))}
        {ownerConflict && ownerConflict.total > ownerConflict.tasks.length ? (
          <p className="py-2 text-[12px] text-muted-foreground">
            共 {ownerConflict.total} 个，仅列出前 {ownerConflict.tasks.length} 个
          </p>
        ) : null}
      </div>
    </Modal>
  )

  return { openMovePicker, movePicker, moveConfirmModal, ownerConflictModal }
}

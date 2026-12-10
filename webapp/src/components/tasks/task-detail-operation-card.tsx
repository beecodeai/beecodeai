/**
 * TaskDetailOperationCard — 任务操作卡：负责人、关注动态、置顶与父任务。
 */
import { useState } from 'react'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { SetParentPicker } from '@/components/tasks/set-parent-picker.js'
import {
  ActionRow,
  FollowButton,
  LabelValue,
  PinButton,
  Separator,
  ToggleRow,
} from '@/components/tasks/task-detail-rows.js'
import { selectOwnerCandidates, TaskOwnerSheet } from '@/components/tasks/task-owner-sheet.js'
import { FormCard } from '@/components/ui'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'

interface TaskDetailOperationCardProps {
  task: TaskConfig
  isClosed: boolean
  isRunning: boolean
}

export function TaskDetailOperationCard({
  task,
  isClosed,
  isRunning,
}: TaskDetailOperationCardProps) {
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false)
  const [parentPickerOpen, setParentPickerOpen] = useState(false)

  const [pendingOwner, setPendingOwner] = useState(false)
  const [pendingWatching, setPendingWatching] = useState(false)
  const [pendingPinned, setPendingPinned] = useState(false)

  const users = useUserStore((state) => state.users)
  const getUser = useUserStore((state) => state.getUser)
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id

  const setOwner = useTaskStore((state) => state.setOwner)
  const setWatching = useTaskStore((state) => state.setWatching)
  const setPinned = useTaskStore((state) => state.setPinned)

  const ownerCandidates = selectOwnerCandidates(users, task.teamMemberIds, task.ownerUserId ?? null)
  const owner = task.ownerUserId != null ? (getUser(task.ownerUserId) ?? null) : null
  const ownerName = owner
    ? owner.id === currentUserId
      ? `${owner.displayName}（我）`
      : owner.displayName
    : '未指派'
  const ownerAccessDenied = task.ownerAccessDenied === true
  const ownerDisplay = ownerAccessDenied ? `${ownerName} · 已失权` : ownerName
  const parentName =
    task.parentTaskId === null ? '未设置' : (task.parentTitle ?? `#${task.parentTaskId}`)

  const handleSetOwner = async (userId: number | null) => {
    setPendingOwner(true)
    try {
      await setOwner(task.id, userId)
      setOwnerPickerOpen(false)
    } catch {
      toast.error('设置负责人失败')
    } finally {
      setPendingOwner(false)
    }
  }

  const handleWatchingChange = async (enabled: boolean) => {
    setPendingWatching(true)
    try {
      await setWatching(task.id, enabled)
    } catch {
      toast.error('更新关注状态失败')
    } finally {
      setPendingWatching(false)
    }
  }

  const handlePinnedChange = async (pinned: boolean) => {
    setPendingPinned(true)
    try {
      await setPinned(task.id, pinned)
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setPendingPinned(false)
    }
  }

  return (
    <>
      <FormCard className="mt-5">
        {isClosed ? (
          <>
            <LabelValue label="负责人" value={ownerDisplay} warn={ownerAccessDenied} />
            <Separator />
            <ToggleRow label="关注动态">
              <FollowButton
                watching={task.watching === true}
                disabled={pendingWatching}
                onToggle={() => void handleWatchingChange(!(task.watching === true))}
              />
            </ToggleRow>
            <Separator />
            <ToggleRow label="置顶">
              <PinButton
                pinned={task.pinnedAt != null}
                disabled={pendingPinned}
                onToggle={() => void handlePinnedChange(task.pinnedAt == null)}
              />
            </ToggleRow>
            <Separator />
            <LabelValue label="父任务" value={parentName} />
          </>
        ) : (
          <>
            <ActionRow
              label="负责人"
              value={ownerDisplay}
              warn={ownerAccessDenied}
              onClick={() => {
                if (task.repoId !== null)
                  void useRepoStore
                    .getState()
                    .fetchRepo(task.repoId)
                    .catch(() => undefined)
                setOwnerPickerOpen(true)
              }}
            />
            <Separator />
            <ToggleRow label="关注动态">
              <FollowButton
                watching={task.watching === true}
                disabled={pendingWatching}
                onToggle={() => void handleWatchingChange(!(task.watching === true))}
              />
            </ToggleRow>
            <Separator />
            <ToggleRow label="置顶">
              <PinButton
                pinned={task.pinnedAt != null}
                disabled={pendingPinned}
                onToggle={() => void handlePinnedChange(task.pinnedAt == null)}
              />
            </ToggleRow>
            <Separator />
            <ActionRow
              label="父任务"
              value={parentName}
              onClick={() => setParentPickerOpen(true)}
            />
          </>
        )}
      </FormCard>

      <TaskOwnerSheet
        visible={ownerPickerOpen}
        owner={owner}
        candidates={ownerCandidates}
        currentUserId={currentUserId}
        canClear={!isRunning}
        ownerAccessDenied={ownerAccessDenied}
        submitting={pendingOwner}
        onSelect={(userId) => void handleSetOwner(userId)}
        onClear={() => void handleSetOwner(null)}
        onClose={() => setOwnerPickerOpen(false)}
      />

      <SetParentPicker
        open={parentPickerOpen}
        onClose={() => setParentPickerOpen(false)}
        task={task}
      />
    </>
  )
}

/**
 * TaskDetailDefinitionCard — 任务定义卡。
 *
 * 标题与标识行、团队 / 代码库选择；描述与重复设置作为子块组合在同一张卡里。
 */
import { Pencil } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { RepoPicker } from '@/components/repo-picker.js'
import { TaskDetailDescription } from '@/components/tasks/task-detail-description.js'
import { TaskDetailRecurring } from '@/components/tasks/task-detail-recurring.js'
import { ActionRow, InfoButton, Separator } from '@/components/tasks/task-detail-rows.js'
import { TaskIdentifierLine } from '@/components/tasks/task-identifier-line.js'
import { TextEditDialog } from '@/components/text-edit-dialog.js'
import { FormCard } from '@/components/ui'
import { formatTaskReferenceFor } from '@/lib/display-labels'
import { isRepoSelectable } from '@/lib/repo-source.js'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import type { TeamConfig } from '@/services/team-store.js'

interface TaskDetailDefinitionCardProps {
  task: TaskConfig
  repoName?: string | null
  repos: RepoConfig[]
  teams: TeamConfig[]
  agents: AgentConfig[]
  repoEditable: boolean
  repoLoading: boolean
  repoLockReason?: string
  isPending: boolean
  isClosed: boolean
  copy: (text: string) => Promise<void>
  copied: boolean
}

export function TaskDetailDefinitionCard({
  task,
  repoName,
  repos,
  teams,
  agents,
  repoEditable,
  repoLoading,
  repoLockReason,
  isPending,
  isClosed,
  copy,
  copied,
}: TaskDetailDefinitionCardProps) {
  const [teamId, setTeamId] = useState<number>(task.teamId)
  const [repoId, setRepoId] = useState<number | null>(task.repoId)
  const [titleDialogOpen, setTitleDialogOpen] = useState(false)
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [repoPickerMode, setRepoPickerMode] = useState<'placement' | 'team'>('team')
  const [changingPlacement, setChangingPlacement] = useState(false)
  const updateTask = useTaskStore((state) => state.updateTask)

  const teamName = teams.find((item) => item.id === teamId)?.name ?? '未知团队'
  const selectedRepoName =
    repos.find((item) => item.id === repoId)?.name ?? (repoId === task.repoId ? repoName : null)
  const repoValue = repoId === null ? '未选择' : selectedRepoName?.trim() || '未知代码库'
  const canEditTitle = isPending || !isClosed

  const handleCopy = () => {
    void copy(`[${formatTaskReferenceFor(task, repoName)}](mention://task/${task.id})`)
  }

  // 换团队：团队做分组、组内是库；点哪个团队的库，团队就跟着变（团队由库推导）。
  const openTeamPicker = () => {
    setRepoPickerMode('placement')
    setRepoPickerOpen(true)
  }

  // 换库：只在当前团队里选。
  const openRepoPicker = () => {
    setRepoPickerMode('team')
    setRepoPickerOpen(true)
  }

  // 确认提交：成功返回 null 并关闭选择器；失败返回错误文案，留在选择器里可重试。
  const applyPlacement = async (nextRepoId: number): Promise<string | null> => {
    if (changingPlacement) return null
    const next = repos.find((repo) => repo.id === nextRepoId)
    if (!next) return '代码库已不可用，请刷新后重试'
    if (next.teamId === teamId && next.id === repoId) {
      setRepoPickerOpen(false)
      return null
    }
    setChangingPlacement(true)
    try {
      await updateTask(task.id, { teamId: next.teamId, repoId: next.id })
      setTeamId(next.teamId)
      setRepoId(next.id)
      setRepoPickerOpen(false)
      toast.success(next.teamId === teamId ? '已更换代码库' : '已更换团队与代码库')
      return null
    } catch (error) {
      return errorText(error)
    } finally {
      setChangingPlacement(false)
    }
  }

  // 两个入口的候选：换团队列全部可选库（按团队分组），换库只列当前团队。
  // 只列可选的库：当前库已归档时不在候选里（卡片行仍显示它），此时列表为空、保存禁用。
  const pickerRepos = repos.filter(
    (repo) => (repoPickerMode === 'placement' || repo.teamId === teamId) && isRepoSelectable(repo),
  )

  const handleTitleSave = async (value: string): Promise<string | null> => {
    const next = value.trim()
    if (!next || next === task.title) return null
    try {
      await updateTask(task.id, { title: next })
      toast.success('保存成功')
      return null
    } catch (error) {
      return errorText(error)
    }
  }

  return (
    <>
      <FormCard className="mt-4">
        <div className="px-4 py-3.5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="line-clamp-2 min-w-0 text-[17px] font-semibold leading-6 text-[#101828]">
              {task.title}
            </h2>
            {canEditTitle && (
              <button
                type="button"
                onClick={() => setTitleDialogOpen(true)}
                className="inline-flex shrink-0 items-center gap-1 pt-0.5 text-[12px] font-semibold text-primary active:opacity-70"
              >
                <Pencil size={13} />
                编辑
              </button>
            )}
          </div>
          <TaskIdentifierLine
            task={task}
            repoName={repoName}
            copied={copied}
            onCopy={handleCopy}
            className="mt-2"
          />
        </div>
        <Separator />
        <TaskDetailDescription task={task} editable={isPending} repoId={repoId} teamId={teamId} />
        {isPending &&
          (repoEditable ? (
            <>
              <ActionRow label="团队" value={teamName} onClick={openTeamPicker} />
              <Separator />
              <ActionRow label="代码库" value={repoValue} onClick={openRepoPicker} />
              <Separator />
            </>
          ) : (
            <>
              <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
                <span className="shrink-0 text-[15px] text-[#344054]">团队</span>
                <span className="ml-auto text-[15px] text-[#344054]">{teamName}</span>
              </div>
              <Separator />
              <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
                <span className="shrink-0 text-[15px] text-[#344054]">代码库</span>
                <span className="ml-auto flex min-w-0 items-center gap-1">
                  <span className="text-scroll text-[15px] text-[#344054]">
                    {repoLoading ? '加载中…' : repoValue}
                  </span>
                  {!repoLoading && repoLockReason && (
                    <InfoButton text={repoLockReason} label="代码库不可更换说明" />
                  )}
                </span>
              </div>
              <Separator />
            </>
          ))}
        <TaskDetailRecurring task={task} agents={agents} isPending={isPending} />
      </FormCard>

      <TextEditDialog
        open={titleDialogOpen}
        onOpenChange={setTitleDialogOpen}
        title="编辑任务标题"
        label="标题"
        value={task.title}
        onSave={handleTitleSave}
      />

      <RepoPicker
        visible={repoPickerOpen}
        title={repoPickerMode === 'placement' ? '选择团队与代码库' : '选择代码库'}
        repos={pickerRepos}
        teamId={teamId}
        groupByTeam={repoPickerMode === 'placement'}
        currentLast={repoPickerMode === 'placement'}
        disabledId={repoId}
        showCurrent
        currentFirst={repoPickerMode === 'team'}
        emptyText={
          repoLoading
            ? '加载中…'
            : repoPickerMode === 'placement'
              ? '还没有可用的代码库。先到代码库页添加或恢复，再回来更换。'
              : '这个团队还没有可用的代码库。先到代码库页添加或恢复，再回来更换。'
        }
        confirmMode
        onConfirm={applyPlacement}
        onClose={() => setRepoPickerOpen(false)}
      />
    </>
  )
}

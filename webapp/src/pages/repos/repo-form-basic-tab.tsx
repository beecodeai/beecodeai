/**
 * 编辑态「基本信息」Tab
 *
 * 归属团队（含「更换」入口）、名称/描述、类型、电脑与本地路径、Git 地址/分支、保存。
 * 已归档、内置 Gitea 等分支由 page 决定是否挂载本组件。
 */
import { ArrowLeftRight, Check, Copy, FolderOpen, GitBranch } from 'lucide-react'
import { toast } from 'sonner'
import { FormCard, FormField, Input, Textarea } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText } from '@/lib/sdk'
import { getComputerLabel } from '@/services/computer-ownership'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import {
  CardDivider,
  InfoRow,
  type OwnerConflict,
  parseOwnerConflict,
  SaveBlock,
  validateLocalPathFormat,
} from './repo-form-shared'

interface RepoFormBasicTabProps {
  repo: RepoConfig
  name: string
  onNameChange: (value: string) => void
  description: string
  onDescriptionChange: (value: string) => void
  gitUrl: string
  onGitUrlChange: (value: string) => void
  branch: string
  onBranchChange: (value: string) => void
  localPath: string
  onLocalPathChange: (value: string) => void
  computerId: number | null
  computers: Computer[]
  onShowComputerPickerChange: (open: boolean) => void
  isLocalPath: boolean
  isBuiltin: boolean
  isGit: boolean
  isGitLike: boolean
  typeLabel: string
  canGovern: boolean
  onOpenMoveTeam: () => void
  dirty: boolean
  error: string
  saving: boolean
  onErrorChange: (error: string) => void
  onSavingChange: (saving: boolean) => void
  onOwnerConflict: (conflict: OwnerConflict) => void
  onSynced: (next: RepoConfig | undefined) => void
}

export function RepoFormBasicTab({
  repo,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  gitUrl,
  onGitUrlChange,
  branch,
  onBranchChange,
  localPath,
  onLocalPathChange,
  computerId,
  computers,
  onShowComputerPickerChange,
  isLocalPath,
  isBuiltin,
  isGit,
  isGitLike,
  typeLabel,
  canGovern,
  onOpenMoveTeam,
  dirty,
  error,
  saving,
  onErrorChange,
  onSavingChange,
  onOwnerConflict,
  onSynced,
}: RepoFormBasicTabProps) {
  const updateRepo = useRepoStore((state) => state.updateRepo)
  const { copy, copied } = useClipboard()

  const normalizedName = name.trim()

  function submitBasic() {
    if (!normalizedName) {
      onErrorChange('请输入名称')
      return
    }
    if (isLocalPath) {
      if (!computerId) {
        onErrorChange('请选择电脑')
        return
      }
      const pathErr = validateLocalPathFormat(localPath)
      if (pathErr) {
        onErrorChange(pathErr)
        return
      }
    }
    if (isGit && !gitUrl.trim()) {
      onErrorChange('请输入 Git 仓库地址')
      return
    }
    void commitBasic()
  }

  async function commitBasic() {
    onSavingChange(true)
    onErrorChange('')
    // 清空 → null（描述落 NULL，分支回落 main）；首尾空白归一
    const base = {
      name: name.trim(),
      description: description.trim() || null,
    }
    try {
      const response = await updateRepo(
        repo.id,
        isLocalPath
          ? { ...base, computerId: computerId as number, localPath: localPath || null }
          : isBuiltin
            ? { ...base, branch: branch.trim() || null }
            : isGit
              ? { ...base, gitUrl: gitUrl || undefined, branch: branch.trim() || null }
              : base,
      )
      onSynced(useRepoStore.getState().getRepo(repo.id))
      if (response.giteaSyncError) {
        toast.error('已保存，但 Gitea 同步失败；详情里可重试')
      } else {
        toast.success('保存成功')
      }
    } catch (e) {
      const conflict = parseOwnerConflict(e)
      if (conflict) {
        onOwnerConflict(conflict)
        return
      }
      onErrorChange(errorText(e))
    } finally {
      onSavingChange(false)
    }
  }

  return (
    <FormCard className="mt-4">
      <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
        <span className="text-[15px] text-muted-foreground">归属团队</span>
        <span className="ml-auto min-w-0 truncate text-[15px] text-foreground">
          {repo.teamName ?? '—'}
        </span>
        {canGovern && (
          <button
            type="button"
            onClick={onOpenMoveTeam}
            className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-primary"
          >
            <ArrowLeftRight size={14} />
            更换
          </button>
        )}
      </div>
      <CardDivider />
      <FormField label="名称" required>
        <Input value={name} onChange={(event) => onNameChange(event.target.value)} />
      </FormField>
      <CardDivider />
      <FormField label="描述">
        <Textarea
          value={description}
          onChange={(e) => onDescriptionChange(e.target.value)}
          placeholder="代码库描述（可选）"
          autoHeight
        />
      </FormField>
      <CardDivider />
      <InfoRow label="类型" value={typeLabel} valueIcon={isGitLike ? GitBranch : FolderOpen} />
      {isLocalPath && (
        <>
          <CardDivider />
          <FormField label="电脑" required>
            <button
              type="button"
              className="w-full truncate rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => onShowComputerPickerChange(true)}
            >
              {computerId ? getComputerLabel(computerId, computers) : '选择电脑'}
            </button>
          </FormField>
          <CardDivider />
          <FormField label="本地路径" required>
            <div className="flex items-center gap-2">
              <FolderOpen size={16} className="shrink-0 text-muted-foreground" />
              <Input
                type="text"
                value={localPath}
                onChange={(e) => {
                  onLocalPathChange(e.target.value)
                  onErrorChange('')
                }}
                placeholder="例如 C:\\work\\project 或 ~/my-project"
                className="flex-1"
              />
            </div>
          </FormField>
        </>
      )}
      {isGitLike && (
        <>
          <CardDivider />
          {isBuiltin ? (
            <FormField
              label="Gitea 仓库"
              action={
                repo.gitUrl ? (
                  <button
                    type="button"
                    onClick={() => void copy(repo.gitUrl ?? '')}
                    className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-primary"
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                    {copied ? '已复制' : '复制'}
                  </button>
                ) : undefined
              }
            >
              <p className="select-text break-all font-mono text-[14px] leading-6 text-foreground">
                {repo.gitUrl ?? (repo.giteaRepoName ? 'Gitea 仓库不可用' : '创建后自动生成')}
              </p>
            </FormField>
          ) : (
            <FormField label="Git 仓库地址">
              <div className="flex items-center gap-2">
                <GitBranch size={16} className="shrink-0 text-muted-foreground" />
                <Input
                  type="text"
                  value={gitUrl}
                  onChange={(e) => onGitUrlChange(e.target.value)}
                  placeholder="https://github.com/user/repo.git"
                  className="flex-1"
                />
              </div>
            </FormField>
          )}
          <CardDivider />
          <FormField label="分支">
            <Input
              type="text"
              value={branch}
              onChange={(e) => onBranchChange(e.target.value)}
              placeholder="main"
            />
            {isBuiltin && (
              <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                只影响之后启动的任务，不会改变 Gitea 仓库的默认分支。
              </p>
            )}
          </FormField>
        </>
      )}
      <SaveBlock error={error} saving={saving} disabled={!dirty || saving} onClick={submitBasic} />
    </FormCard>
  )
}

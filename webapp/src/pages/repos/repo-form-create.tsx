/**
 * 创建代码库视图（/repos/create）
 *
 * 类型选择、归属团队、名称/描述、电脑与 Git 地址，以及提交创建。
 * 归属团队选择器弹层由 page 持有（创建与编辑共用同一个），这里只放入口与节点。
 */
import { FolderOpen, GitBranch, Loader2 } from 'lucide-react'
import type { ElementType, ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import type { Computer } from '@/lib/schemas/computers-api'
import type { RepoType } from '@/lib/schemas/repos-api'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import type { TeamConfig } from '@/services/team-store'
import { CardDivider, validateLocalPathFormat } from './repo-form-shared'

interface RepoFormCreateProps {
  giteaEnabled: boolean
  teams: TeamConfig[]
  teamId: number
  onOpenTeamPicker: () => void
  /** 创建与编辑共用的归属团队选择器，由 page 渲染。 */
  teamPicker: ReactNode
  name: string
  onNameChange: (value: string) => void
  description: string
  onDescriptionChange: (value: string) => void
  repoType: RepoType
  onRepoTypeChange: (type: RepoType) => void
  gitUrl: string
  onGitUrlChange: (value: string) => void
  branch: string
  onBranchChange: (value: string) => void
  localPath: string
  onLocalPathChange: (value: string) => void
  computerId: number | null
  onComputerIdChange: (computerId: number | null) => void
  computers: Computer[]
  showComputerPicker: boolean
  onShowComputerPickerChange: (open: boolean) => void
  error: string
  onErrorChange: (error: string) => void
  saving: boolean
  onSavingChange: (saving: boolean) => void
}

export function RepoFormCreate({
  giteaEnabled,
  teams,
  teamId,
  onOpenTeamPicker,
  teamPicker,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  repoType,
  onRepoTypeChange,
  gitUrl,
  onGitUrlChange,
  branch,
  onBranchChange,
  localPath,
  onLocalPathChange,
  computerId,
  onComputerIdChange,
  computers,
  showComputerPicker,
  onShowComputerPickerChange,
  error,
  onErrorChange,
  saving,
  onSavingChange,
}: RepoFormCreateProps) {
  const repos = useRepoStore((state) => state.repos)
  const addRepo = useRepoStore((state) => state.addRepo)
  const navigate = useNavigate()

  const normalizedName = name.trim()
  const nameDuplicate = repos.some(
    (item) =>
      item.teamId === teamId &&
      item.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const repoTypeOptions: { type: RepoType; label: string; Icon: ElementType }[] = [
    { type: 'git', label: 'Git 仓库', Icon: GitBranch },
    { type: 'local_path', label: '本地路径', Icon: FolderOpen },
    { type: 'empty', label: '临时目录', Icon: FolderOpen },
    ...(giteaEnabled
      ? [{ type: 'builtin_gitea' as const, label: '内置 Gitea', Icon: GitBranch }]
      : []),
  ]
  const isGit = repoType === 'git'
  const isBuiltin = repoType === 'builtin_gitea'
  const isGitLike = isGit || isBuiltin
  const canSave =
    normalizedName &&
    teamId > 0 &&
    !nameDuplicate &&
    !saving &&
    (repoType === 'empty' ||
      isBuiltin ||
      (isGit && Boolean(gitUrl.trim())) ||
      (computerId !== null && !validateLocalPathFormat(localPath)))

  function handleTypeChange(type: RepoType) {
    onErrorChange('')
    onRepoTypeChange(type)
    if (type === 'git') {
      onLocalPathChange('')
    } else if (type === 'builtin_gitea') {
      onGitUrlChange('')
      onLocalPathChange('')
    } else if (type === 'local_path') {
      onGitUrlChange('')
    } else {
      onGitUrlChange('')
      onLocalPathChange('')
    }
  }

  function handleCreate() {
    // 创建前置校验
    if (!normalizedName) {
      onErrorChange('请输入名称')
      return
    }
    if (nameDuplicate) {
      onErrorChange('该名称已存在')
      return
    }
    if (repoType === 'local_path') {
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
    if (repoType === 'git' && !gitUrl.trim()) {
      onErrorChange('请输入 Git 仓库地址')
      return
    }
    onErrorChange('')
    onSavingChange(true)

    const base = {
      teamId,
      name: normalizedName,
      repoType,
      description: description.trim() || undefined,
    }

    // 工作区配置（工作子目录 / 初始化脚本 / 缓存）不在创建页配置，统一在详情页「工作区」Tab 处理
    addRepo(
      repoType === 'git'
        ? {
            ...base,
            gitUrl: gitUrl || undefined,
            branch: branch.trim() || undefined,
          }
        : repoType === 'builtin_gitea'
          ? base
          : repoType === 'local_path'
            ? {
                ...base,
                computerId: computerId as number,
                localPath: localPath.trim(),
              }
            : base,
    )
      .then((created) => {
        if (created.giteaSyncError) {
          toast.error('代码库已创建，但 Gitea 同步失败；详情里可重试')
        } else {
          toast.success('代码库已创建')
        }
        navigate('/repos/' + created.id, { replace: true })
      })
      .catch((e) => {
        onErrorChange(errorText(e))
      })
      .finally(() => {
        onSavingChange(false)
      })
  }

  return (
    <PageLayout>
      <PageHeader title="创建代码库" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          {/* 类型选择 */}
          <FormField label="代码库类型">
            <div className="flex gap-1.5">
              {repoTypeOptions.map(({ type, label, Icon }) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => handleTypeChange(type)}
                  className={cn(
                    'flex-1 flex items-center justify-center gap-1 rounded-lg border px-1 py-2.5 text-xs font-medium transition-colors',
                    repoType === type
                      ? 'bg-primary text-primary-foreground border-primary'
                      : 'bg-card text-muted-foreground border-border hover:bg-accent',
                  )}
                >
                  <Icon size={14} />
                  {label}
                </button>
              ))}
            </div>
          </FormField>

          <FormField label="归属团队" required>
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input bg-background px-3 text-left text-base text-foreground"
              onClick={onOpenTeamPicker}
              disabled={teams.length === 0}
            >
              <span className="truncate">
                {teams.find((team) => team.id === teamId)?.name ??
                  (teams.length > 0 ? '选择团队' : '你还没有加入团队')}
              </span>
              <span className="text-muted-foreground">›</span>
            </button>
          </FormField>
          <CardDivider />

          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              placeholder="例如：官方网站"
              autoComplete="off"
              error={nameDuplicate ? '该名称已存在' : undefined}
            />
          </FormField>

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => onDescriptionChange(e.target.value)}
              placeholder="代码库描述（可选）"
              autoHeight
            />
          </FormField>

          {repoType === 'local_path' && (
            <FormField label="电脑" required>
              <button
                type="button"
                className="w-full truncate rounded-md border border-input px-3 py-2 text-left text-sm"
                onClick={() => onShowComputerPickerChange(true)}
              >
                {availableComputers.find((computer) => computer.id === computerId)?.name ||
                  '选择电脑'}
              </button>
            </FormField>
          )}

          {isGitLike ? (
            isBuiltin ? (
              <>
                <FormField label="Gitea 仓库">
                  <div className="flex items-center gap-2">
                    <GitBranch size={16} className="shrink-0 text-muted-foreground" />
                    <p className="text-sm">创建后自动生成</p>
                  </div>
                </FormField>

                <FormField label="分支">
                  <p className="text-sm">自动</p>
                </FormField>
              </>
            ) : (
              <>
                <FormField label="Git 仓库地址">
                  <div className="flex items-center gap-2">
                    <GitBranch size={16} className="text-muted-foreground shrink-0" />
                    <Input
                      type="text"
                      value={gitUrl}
                      onChange={(e) => onGitUrlChange(e.target.value)}
                      placeholder="https://github.com/user/repo.git"
                      className="flex-1"
                    />
                  </div>
                </FormField>

                <FormField label="分支">
                  <Input
                    type="text"
                    value={branch}
                    onChange={(e) => onBranchChange(e.target.value)}
                    placeholder="main"
                  />
                </FormField>
              </>
            )
          ) : repoType === 'local_path' ? (
            <FormField label="本地路径" required>
              <div className="flex items-center gap-2">
                <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                <Input
                  type="text"
                  value={localPath}
                  onChange={(e) => {
                    onLocalPathChange(e.target.value)
                    onErrorChange('')
                  }}
                  placeholder="例如 C:\\work\\project 或 ~/my-project"
                  className="flex-1"
                  error={
                    localPath && validateLocalPathFormat(localPath)
                      ? validateLocalPathFormat(localPath)!
                      : undefined
                  }
                />
              </div>
            </FormField>
          ) : null}
        </div>
      </div>

      <PickerModal
        visible={showComputerPicker}
        title="选择电脑"
        items={availableComputers.map(
          (computer) =>
            ({
              id: computer.id,
              label: computer.name,
              subtitle: undefined,
            }) satisfies PickerItem,
        )}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') onComputerIdChange(item.id)
        }}
        onClose={() => onShowComputerPickerChange(false)}
      />

      {teamPicker}

      <PageFooter>
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleCreate}
          disabled={!canSave}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
        </Button>
      </PageFooter>
    </PageLayout>
  )
}

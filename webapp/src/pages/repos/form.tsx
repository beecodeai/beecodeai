/**
 * RepoForm — 代码库创建/编辑共用页面
 *
 * 路由 /repos/create 与 /repos/:id 渲染同一个组件：无 id = 创建；有 id = 编辑。
 * 创建成功后会 replace 到新代码库的编辑页（同一组件），不跳列表；
 * 编辑保存后留在本页并重灌表单清除 dirty。
 */
import {
  ArrowLeftRight,
  Check,
  Copy,
  FolderOpen,
  GitBranch,
  Loader2,
  Lock,
  Pin,
  Save,
  Trash2,
} from 'lucide-react'
import { type ElementType, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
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
  Switch,
  Textarea,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { RepoType } from '@/lib/schemas/repos-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { tasksAffectedByRepo } from '@/services/deletion-impact'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { RepoSetupField } from './repo-setup-fields'

function validateLocalPathFormat(value: string): string | null {
  return value.trim() ? null : '请输入本地路径'
}

export function RepoForm() {
  const { id: idParam } = useParams<{ id: string }>()
  const isEdit = idParam !== undefined
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const { repos, addRepo, updateRepo, removeRepo, fetchRepo, setPinned, provisionRepo } =
    useRepoStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  const repo = isEdit ? repos.find((r) => r.id === id) : undefined
  const teams = useTeamStore((state) => state.teams)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const [searchParams] = useSearchParams()
  const requestedTeamId = Number(searchParams.get('team') ?? 0)

  const [teamId, setTeamId] = useState<number>(() => repo?.teamId ?? requestedTeamId ?? 0)
  const [repoType, setRepoType] = useState<RepoType>(() => repo?.repoType ?? 'git')
  const [name, setName] = useState(() => repo?.name ?? '')
  const [description, setDescription] = useState(() => repo?.description ?? '')
  const [gitUrl, setGitUrl] = useState(() => repo?.gitUrl ?? '')
  const [branch, setBranch] = useState(() => (isEdit ? (repo?.branch ?? '') : 'main'))
  const [subdirectory, setSubdirectory] = useState(() => repo?.subdirectory ?? '')
  const [localPath, setLocalPath] = useState(() => repo?.localPath ?? '')
  const [computerId, setComputerId] = useState<number | null>(() => repo?.computerId ?? null)
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [teamPickerOpen, setTeamPickerOpen] = useState(false)
  const [allowInitScript, setAllowInitScript] = useState(() => repo?.allowInitScript ?? false)
  const [initSource, setInitSource] = useState<'repo_file' | 'database'>(
    () => repo?.initSource ?? 'repo_file',
  )
  const [initSh, setInitSh] = useState(() => repo?.initSh ?? '')
  const [workdirCacheSource, setWorkdirCacheSource] = useState<'repo_file' | 'database'>(
    () => repo?.workdirCacheSource ?? 'repo_file',
  )
  const [workdirCacheJson, setWorkdirCacheJson] = useState(() => repo?.workdirCacheJson ?? '')
  const [activeTab, setActiveTab] = useState<'basic' | 'workspace'>('basic')
  const [saving, setSaving] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [ownerConflict, setOwnerConflict] = useState<OwnerConflict | null>(null)
  const [moveConfirmOpen, setMoveConfirmOpen] = useState(false)
  const [movePickerOpen, setMovePickerOpen] = useState(false)
  const [moveTargetId, setMoveTargetId] = useState<number | null>(null)
  const [moveError, setMoveError] = useState('')
  const [moving, setMoving] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [provisioning, setProvisioning] = useState(false)
  const [recreateConfirmOpen, setRecreateConfirmOpen] = useState(false)
  const { copy, copied } = useClipboard()
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'denied' | 'missing' | 'error'>(
    isEdit ? 'loading' : 'ready',
  )
  const [loadError, setLoadError] = useState('')

  const hydratedRepoId = useRef<number | null>(null)

  const availableComputers = computers.filter((computer) => computer.deletedAt === null)

  const loadRepo = useCallback(async () => {
    if (!id) {
      setLoadState('missing')
      return
    }
    setLoadState('loading')
    try {
      await fetchRepo(id)
      setLoadState('ready')
    } catch (cause) {
      if (isSdkError(cause) && cause.code === 'PermissionDenied') setLoadState('denied')
      else if (isSdkError(cause) && cause.code === 'ObjectNotFound') setLoadState('missing')
      else {
        setLoadError(errorText(cause))
        setLoadState('error')
      }
    }
  }, [fetchRepo, id])

  useEffect(() => {
    if (isEdit) void loadRepo()
  }, [isEdit, loadRepo])

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (teams.length === 0) void fetchTeams()
  }, [teams.length, fetchTeams])

  useEffect(() => {
    if (teamId === 0 && teams.length > 0) setTeamId(requestedTeamId || teams[0]!.id)
  }, [requestedTeamId, teamId, teams])

  useEffect(() => {
    if (repo && hydratedRepoId.current !== repo.id) {
      hydratedRepoId.current = repo.id
      setTeamId(repo.teamId)
      setRepoType(repo.repoType)
      setName(repo.name)
      setDescription(repo.description ?? '')
      setGitUrl(repo.gitUrl ?? '')
      setBranch(repo.branch)
      setSubdirectory(repo.subdirectory ?? '')
      setLocalPath(repo.localPath ?? '')
      setComputerId(repo.computerId)
      setAllowInitScript(repo.allowInitScript ?? false)
      setInitSource(repo.initSource)
      setInitSh(repo.initSh ?? '')
      setWorkdirCacheSource(repo.workdirCacheSource)
      setWorkdirCacheJson(repo.workdirCacheJson ?? '')
    }
  }, [repo])

  const moveTargetName = teams.find((team) => team.id === moveTargetId)?.name ?? '目标团队'
  const normalizedName = name.trim()
  const nameDuplicate = repos.some(
    (item) =>
      item.teamId === teamId &&
      item.id !== repo?.id &&
      item.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  const canEdit = !isEdit || repo?.canManage === true
  const canGovern = repo?.canGovern === true
  const readOnly = isEdit && repo !== undefined && !canEdit
  const isLocalPath = repoType === 'local_path'
  const isGit = repoType === 'git'
  const isBuiltin = repoType === 'builtin_gitea'
  const isGitLike = isGit || isBuiltin
  const isEmpty = repoType === 'empty'
  const typeLabel = isBuiltin
    ? '内置 Git'
    : isGit
      ? 'Git 仓库'
      : isLocalPath
        ? '本地路径'
        : '临时目录'
  const builtinState =
    isBuiltin && repo
      ? repo.gitUrl === null
        ? repo.giteaRepoName
          ? 'unavailable'
          : repo.giteaSyncError
            ? 'failed'
            : 'creating'
        : repo.giteaSyncError
          ? 'sync-error'
          : 'ok'
      : null
  const canSave =
    normalizedName &&
    teamId > 0 &&
    !nameDuplicate &&
    !saving &&
    (repoType === 'empty' ||
      isBuiltin ||
      (repoType === 'git' && Boolean(gitUrl.trim())) ||
      (computerId !== null && !validateLocalPathFormat(localPath)))

  const basicDirty =
    repo === undefined
      ? false
      : name.trim() !== repo.name ||
        description !== (repo.description ?? '') ||
        (isLocalPath
          ? computerId !== repo.computerId || localPath !== (repo.localPath ?? '')
          : isBuiltin
            ? branch !== repo.branch
            : isGit
              ? gitUrl !== (repo.gitUrl ?? '') || branch !== repo.branch
              : false)

  const workspaceDirty =
    repo !== undefined &&
    isGitLike &&
    (subdirectory !== (repo.subdirectory ?? '') ||
      allowInitScript !== (repo.allowInitScript ?? false) ||
      initSource !== repo.initSource ||
      (initSource === 'database' && initSh !== (repo.initSh ?? '')) ||
      workdirCacheSource !== repo.workdirCacheSource ||
      (workdirCacheSource === 'database' && workdirCacheJson !== (repo.workdirCacheJson ?? '')))

  function handleTypeChange(type: RepoType) {
    setError('')
    setRepoType(type)
    if (type === 'git') {
      setLocalPath('')
    } else if (type === 'builtin_gitea') {
      setGitUrl('')
      setLocalPath('')
    } else if (type === 'local_path') {
      setGitUrl('')
      setSubdirectory('')
    } else {
      setGitUrl('')
      setLocalPath('')
      setSubdirectory('')
    }
  }

  function handleCreate() {
    if (!isEdit) {
      // 创建前置校验
      if (!normalizedName) {
        setError('请输入名称')
        return
      }
      if (nameDuplicate) {
        setError('该名称已存在')
        return
      }
      if (repoType === 'local_path') {
        if (!computerId) {
          setError('请选择电脑')
          return
        }
        const pathErr = validateLocalPathFormat(localPath)
        if (pathErr) {
          setError(pathErr)
          return
        }
      }
      if (repoType === 'git' && !gitUrl.trim()) {
        setError('请输入 Git 仓库地址')
        return
      }
      setError('')
      setSaving(true)

      const base = {
        teamId,
        name: normalizedName,
        repoType,
        description: description.trim() || undefined,
      }

      addRepo(
        repoType === 'git'
          ? {
              ...base,
              gitUrl: gitUrl || undefined,
              branch: branch.trim() || undefined,
              subdirectory: subdirectory || null,
              allowInitScript,
              initSh: initSource === 'database' ? initSh : null,
              workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
            }
          : repoType === 'builtin_gitea'
            ? {
                ...base,
                subdirectory: subdirectory || null,
                allowInitScript,
                initSh: initSource === 'database' ? initSh : null,
                workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
              }
            : repoType === 'local_path'
              ? {
                  ...base,
                  computerId: computerId as number,
                  localPath: localPath.trim(),
                }
              : base,
      )
        .then(({ repo: created, pendingUserIds }) => {
          if (created.giteaSyncError) {
            toast.error('代码库已创建，但 Gitea 同步失败；详情里可重试')
          } else {
            toast.success('代码库已创建')
            if (pendingUserIds.length > 0)
              toast.info(String(pendingUserIds.length) + ' 位成员还没登录过 Gitea，登录后可访问')
          }
          navigate('/repos/' + created.id, { replace: true })
        })
        .catch((e) => {
          setError(errorText(e))
        })
        .finally(() => {
          setSaving(false)
        })
      return
    }
  }

  // 保存成功后只回写本 Tab 的字段，不做整表重灌：
  // 既让 dirty 收敛（空值由 server 归一/回落默认值，本地回到 server 返回的值），
  // 又避免冲掉另一个 Tab 未保存的编辑。
  function syncBasicFrom(next: RepoConfig | undefined) {
    if (!next) return
    setTeamId(next.teamId)
    setName(next.name)
    setDescription(next.description ?? '')
    setGitUrl(next.gitUrl ?? '')
    setBranch(next.branch)
    setComputerId(next.computerId)
    setLocalPath(next.localPath ?? '')
  }

  function syncWorkspaceFrom(next: RepoConfig | undefined) {
    if (!next) return
    setSubdirectory(next.subdirectory ?? '')
    setAllowInitScript(next.allowInitScript ?? false)
    setInitSource(next.initSource)
    setInitSh(next.initSh ?? '')
    setWorkdirCacheSource(next.workdirCacheSource)
    setWorkdirCacheJson(next.workdirCacheJson ?? '')
  }

  function submitBasic() {
    if (!repo) return
    if (!normalizedName) {
      setError('请输入名称')
      return
    }
    if (isLocalPath) {
      if (!computerId) {
        setError('请选择电脑')
        return
      }
      const pathErr = validateLocalPathFormat(localPath)
      if (pathErr) {
        setError(pathErr)
        return
      }
    }
    if (isGit && !gitUrl.trim()) {
      setError('请输入 Git 仓库地址')
      return
    }
    void commitBasic()
  }

  async function commitBasic() {
    if (!repo) return
    setSaving(true)
    setError('')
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
      syncBasicFrom(useRepoStore.getState().getRepo(repo.id))
      if (response.giteaSyncError) {
        toast.error('已保存，但 Gitea 同步失败；详情里可重试')
      } else {
        toast.success('保存成功')
        const pending = response.giteaPendingUserIds?.length ?? 0
        if (pending > 0) toast.info(String(pending) + ' 位成员还没登录过 Gitea，登录后可访问')
      }
    } catch (e) {
      const conflict = parseOwnerConflict(e)
      if (conflict) {
        setOwnerConflict(conflict)
        return
      }
      setError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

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
      syncBasicFrom(useRepoStore.getState().getRepo(repo.id))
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
        setOwnerConflict(conflict)
        return
      }
      setMoveError(errorText(e))
    } finally {
      setMoving(false)
    }
  }

  function submitWorkspace() {
    if (!repo) return
    setSaving(true)
    setError('')
    updateRepo(repo.id, {
      subdirectory: subdirectory || null,
      allowInitScript,
      initSh: initSource === 'database' ? initSh : null,
      workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
    })
      .then(() => {
        syncWorkspaceFrom(useRepoStore.getState().getRepo(repo.id))
        toast.success('保存成功')
      })
      .catch((e) => {
        setError(errorText(e))
      })
      .finally(() => {
        setSaving(false)
      })
  }

  async function handleTogglePin() {
    if (!repo || pinning) return
    setPinning(true)
    try {
      await setPinned(repo.id, repo.pinnedAt === null)
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setPinning(false)
    }
  }

  async function handleProvision(recreateMissing = false, allowRecreate = true) {
    if (!repo) return
    setProvisioning(true)
    setError('')
    try {
      const result = await provisionRepo(repo.id, { recreateMissing })
      syncBasicFrom(useRepoStore.getState().getRepo(repo.id))
      if (result.giteaErrorCode === 'gitea_repo_missing' && !recreateMissing) {
        if (allowRecreate) setRecreateConfirmOpen(true)
        else toast.error('Gitea 仓库已被删除，请用重试入口重新创建')
        return
      }
      if (result.giteaSyncError) {
        toast.error('同步失败：' + result.giteaSyncError)
      } else {
        toast.success('已同步')
        if (result.giteaPendingUserIds.length > 0)
          toast.info(
            String(result.giteaPendingUserIds.length) + ' 位成员还没登录过 Gitea，登录后可访问',
          )
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setProvisioning(false)
    }
  }

  function confirmRecreate() {
    setRecreateConfirmOpen(false)
    void handleProvision(true)
  }

  function handleDelete() {
    if (!repo) return
    setDeleting(true)
    setError('')
    removeRepo(repo.id)
      .then(() => {
        toast.success('代码库已删除')
        navigate('/repos', { replace: true })
      })
      .catch((e) => {
        setError(errorText(e))
      })
      .finally(() => {
        setDeleting(false)
      })
  }

  async function openDeleteSheet() {
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await refreshTaskLists({ throwOnError: true })
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  // 创建与编辑共用同一个归属团队选择器：创建分支提前 return，
  // 弹层只写在编辑分支里会让创建页点了没反应（task 44323）。
  const teamPicker = (
    <PickerModal
      visible={teamPickerOpen}
      title="选择归属团队"
      items={teams.map((team) => ({ id: team.id, label: team.name }) satisfies PickerItem)}
      selectedId={teamId}
      onSelect={(item) => {
        if (typeof item.id === 'number') setTeamId(item.id)
        setTeamPickerOpen(false)
      }}
      onClose={() => setTeamPickerOpen(false)}
    />
  )

  if (!isEdit) {
    return (
      <PageLayout>
        <PageHeader title="创建代码库" backButton />

        {/* Form */}
        <div className="flex-1 overflow-auto">
          <div className="mt-2 divide-y divide-border">
            {/* 类型选择 */}
            <FormField label="代码库类型">
              <div className="flex gap-1.5">
                {(
                  [
                    { type: 'git', label: 'Git 仓库', Icon: GitBranch },
                    { type: 'local_path', label: '本地路径', Icon: FolderOpen },
                    { type: 'empty', label: '临时目录', Icon: FolderOpen },
                    { type: 'builtin_gitea', label: '内置 Git', Icon: GitBranch },
                  ] as const
                ).map(({ type, label, Icon }) => (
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
                onClick={() => setTeamPickerOpen(true)}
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
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：官方网站"
                autoComplete="off"
                error={nameDuplicate ? '该名称已存在' : undefined}
              />
            </FormField>

            <FormField label="描述">
              <Textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="代码库描述（可选）"
                autoHeight
              />
            </FormField>

            {repoType === 'local_path' && (
              <FormField label="电脑" required>
                <button
                  type="button"
                  className="w-full truncate rounded-md border border-input px-3 py-2 text-left text-sm"
                  onClick={() => setShowComputerPicker(true)}
                >
                  {availableComputers.find((computer) => computer.id === computerId)?.name ||
                    '选择电脑'}
                </button>
              </FormField>
            )}

            {isGitLike ? (
              <>
                {isBuiltin ? (
                  <>
                    <FormField label="Gitea 仓库">
                      <div className="flex items-start gap-2">
                        <GitBranch size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
                        <div>
                          <p className="text-sm">
                            {repo?.gitUrl ??
                              (repo?.giteaRepoName ? 'Gitea 仓库不可用' : '创建后自动生成')}
                          </p>
                          <p className="mt-1 text-xs leading-5 text-muted-foreground">
                            {repo && !repo.gitUrl && repo.giteaRepoName
                              ? 'Gitea 仓库当前不可用，请在上方重试或重新创建。'
                              : '创建后会自动生成 Gitea 仓库地址，详情里可以查看。'}
                          </p>
                        </div>
                      </div>
                    </FormField>

                    <FormField label="默认分支">
                      <p className="text-sm">自动</p>
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">
                        以 Gitea 仓库的默认分支为准，创建后可在详情里修改。
                      </p>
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
                          onChange={(e) => setGitUrl(e.target.value)}
                          placeholder="https://github.com/user/repo.git"
                          className="flex-1"
                        />
                      </div>
                    </FormField>

                    <FormField label="默认分支">
                      <Input
                        type="text"
                        value={branch}
                        onChange={(e) => setBranch(e.target.value)}
                        placeholder="main"
                      />
                    </FormField>
                  </>
                )}

                <FormField label="工作子目录">
                  <div className="space-y-1">
                    <Input
                      type="text"
                      value={subdirectory}
                      onChange={(e) => setSubdirectory(e.target.value)}
                      placeholder="留空表示仓库根目录"
                    />
                    <p className="text-xs text-muted-foreground">
                      作为智能体的建议工作范围；编程引擎仍从仓库根目录启动。
                    </p>
                  </div>
                </FormField>

                <FormField label="初始化脚本">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm">允许执行代码库初始化（init/cache）</p>
                      <p className="text-xs text-muted-foreground">
                        开启后会执行所选来源的初始化脚本和工作目录缓存命令：Linux 与 macOS
                        执行，Windows 只拉取源码
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={allowInitScript}
                      onClick={() => setAllowInitScript(!allowInitScript)}
                      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                        allowInitScript ? 'bg-primary' : 'bg-input'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                          allowInitScript ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>
                </FormField>
                <RepoSetupField
                  kind="init"
                  label="init.sh 来源"
                  filePath=".beecodeai/init.sh"
                  source={initSource}
                  value={initSh}
                  onSourceChange={setInitSource}
                  onValueChange={setInitSh}
                />
                <RepoSetupField
                  kind="workdir-cache"
                  label="工作目录缓存来源"
                  filePath=".beecodeai/workdir-cache.json"
                  source={workdirCacheSource}
                  value={workdirCacheJson}
                  onSourceChange={setWorkdirCacheSource}
                  onValueChange={setWorkdirCacheJson}
                />
              </>
            ) : repoType === 'local_path' ? (
              <FormField label="本地路径" required>
                <div className="flex items-center gap-2">
                  <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                  <Input
                    type="text"
                    value={localPath}
                    onChange={(e) => {
                      setLocalPath(e.target.value)
                      setError('')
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
            if (typeof item.id === 'number') setComputerId(item.id)
          }}
          onClose={() => setShowComputerPicker(false)}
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

  if (loadState === 'denied') {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background text-muted-foreground">
            <Lock size={28} />
          </div>
          <p className="text-sm text-foreground">你没有访问这个代码库的权限</p>
          <p className="text-xs text-muted-foreground">
            它可能仅对成员开放；需要访问请联系库负责人
          </p>
        </div>
      </PageLayout>
    )
  }

  if (loadState === 'missing') {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  if (!repo) {
    if (loadState === 'loading') {
      return (
        <PageLayout>
          <PageHeader title="代码库" backButton />
          <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
            加载中…
          </div>
        </PageLayout>
      )
    }
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">{loadError || '加载失败'}</p>
          <Button variant="ghost" size="sm" onClick={() => void loadRepo()}>
            重试
          </Button>
        </div>
      </PageLayout>
    )
  }

  function builtinStatusBanner(interactive: boolean) {
    if (!isBuiltin || !repo || builtinState === null || builtinState === 'ok') return null
    if (builtinState === 'creating')
      return (
        <div className="mx-4 mt-4 rounded-xl bg-muted px-3.5 py-3 text-sm">
          <p className="font-medium text-foreground">正在创建 Gitea 仓库…</p>
          <p className="mt-1 leading-5 text-muted-foreground">
            通常几秒内完成；完成后刷新本页即可看到仓库地址。
          </p>
          {interactive && canGovern && (
            <div className="mt-3">
              <Button
                size="sm"
                variant="outline"
                className="border-destructive/30 text-destructive"
                onClick={() => void openDeleteSheet()}
                disabled={deleting}
              >
                删除代码库
              </Button>
            </div>
          )}
        </div>
      )
    if (builtinState === 'failed')
      return (
        <div className="mx-4 mt-4 rounded-xl bg-destructive/10 px-3.5 py-3 text-sm">
          <p className="font-medium text-destructive">创建未完成</p>
          <p className="mt-1 leading-5 text-destructive">{repo.giteaSyncError}</p>
          {interactive && (
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={() => void handleProvision()} disabled={provisioning}>
                {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
                重试
              </Button>
              {canGovern && (
                <Button
                  size="sm"
                  variant="outline"
                  className="border-destructive/30 text-destructive"
                  onClick={() => void openDeleteSheet()}
                  disabled={deleting}
                >
                  删除代码库
                </Button>
              )}
            </div>
          )}
        </div>
      )
    if (builtinState === 'unavailable')
      return (
        <div className="mx-4 mt-4 rounded-xl bg-destructive/10 px-3.5 py-3 text-sm">
          <p className="font-medium text-destructive">Gitea 仓库不可用</p>
          <p className="mt-1 leading-5 text-destructive">
            {repo.giteaSyncError ?? 'Gitea 仓库当前不可用，请重试。'}
          </p>
          <p className="mt-1 leading-5 text-muted-foreground">
            代码库暂时不可用。修复 Gitea 后可在本页重试；若仓库已被删除，重试时会提示重新创建。
          </p>
          {interactive && (
            <div className="mt-3">
              <Button size="sm" onClick={() => void handleProvision()} disabled={provisioning}>
                {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
                重试
              </Button>
            </div>
          )}
        </div>
      )
    return (
      <div className="mx-4 mt-4 rounded-xl bg-amber-50 px-3.5 py-3 text-sm text-amber-700">
        <p className="font-medium">代码库可用；Gitea 同步失败</p>
        <p className="mt-1 leading-5">{repo.giteaSyncError}</p>
        {interactive && (
          <div className="mt-3">
            <Button size="sm" onClick={() => void handleProvision()} disabled={provisioning}>
              {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
              重试
            </Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title={repo.name}
        backButton
        rightAction={
          <Button
            variant="ghost"
            size="icon"
            aria-label={repo.pinnedAt === null ? '置顶代码库' : '取消置顶'}
            disabled={pinning}
            onClick={() => void handleTogglePin()}
          >
            <Pin
              size={18}
              className={
                repo.pinnedAt === null ? 'text-muted-foreground' : 'fill-current text-primary'
              }
            />
          </Button>
        }
      />

      {isGitLike && !readOnly && <DetailTabBar active={activeTab} onChange={setActiveTab} />}

      <div
        className="flex-1 overflow-auto bg-muted/30"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {readOnly ? (
          <>
            {builtinStatusBanner(false)}
            <FormCard className="mt-4">
              <InfoRow label="归属团队" value={repo.teamName ?? '—'} />
              <CardDivider />
              <InfoRow label="名称" value={repo.name} />
              <CardDivider />
              <InfoRow label="描述" value={repo.description || '—'} />
              <CardDivider />
              <InfoRow
                label="类型"
                value={typeLabel}
                valueIcon={isGitLike ? GitBranch : FolderOpen}
              />
              {isEmpty ? null : isLocalPath ? (
                <>
                  <CardDivider />
                  <InfoRow
                    label="电脑"
                    value={computerId ? getComputerLabel(computerId, computers) : '—'}
                  />
                  <CardDivider />
                  <InfoRow label="本地路径" value={repo.localPath ?? '—'} />
                </>
              ) : isBuiltin ? (
                <>
                  <CardDivider />
                  <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
                    <span className="shrink-0 text-[15px] text-muted-foreground">Gitea 仓库</span>
                    <div className="min-w-0 flex-1 text-scroll text-[15px] text-foreground">
                      {repo.gitUrl ?? (repo.giteaRepoName ? 'Gitea 仓库不可用' : '创建后自动生成')}
                    </div>
                    {repo.gitUrl && (
                      <button
                        type="button"
                        onClick={() => void copy(repo.gitUrl ?? '')}
                        className="inline-flex shrink-0 items-center gap-1 text-xs text-primary"
                      >
                        {copied ? <Check size={12} /> : <Copy size={12} />}
                        {copied ? '已复制' : '复制地址'}
                      </button>
                    )}
                  </div>
                  <CardDivider />
                  <InfoRow label="默认分支" value={repo.branch || 'main'} />
                </>
              ) : (
                <>
                  <CardDivider />
                  <InfoRow label="Git 仓库地址" value={repo.gitUrl ?? '—'} />
                  <CardDivider />
                  <InfoRow label="默认分支" value={repo.branch || 'main'} />
                </>
              )}
            </FormCard>
            <p className="px-4 pt-3 text-xs text-muted-foreground">
              你不是该团队成员，只能查看这个代码库。
            </p>
          </>
        ) : isGitLike && activeTab === 'workspace' ? (
          <FormCard className="mt-4">
            <FormField label="工作子目录">
              <div className="space-y-1">
                <Input
                  type="text"
                  value={subdirectory}
                  onChange={(e) => setSubdirectory(e.target.value)}
                  placeholder="留空表示仓库根目录"
                />
                <p className="text-xs text-muted-foreground/60">智能体的建议工作范围。</p>
              </div>
            </FormField>
            <CardDivider />
            <FormField label="初始化脚本">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm">允许执行代码库初始化（init/cache）</p>
                  <p className="mt-1 text-xs text-muted-foreground/60">
                    开启后会执行所选来源的初始化脚本和工作目录缓存命令：Linux 与 macOS 执行，Windows
                    只拉取源码
                  </p>
                </div>
                <Switch checked={allowInitScript} onCheckedChange={setAllowInitScript} />
              </div>
            </FormField>
            <CardDivider />
            <RepoSetupField
              kind="init"
              label="init.sh 来源"
              filePath=".beecodeai/init.sh"
              source={initSource}
              value={initSh}
              onSourceChange={setInitSource}
              onValueChange={setInitSh}
            />
            <CardDivider />
            <RepoSetupField
              kind="workdir-cache"
              label="工作目录缓存来源"
              filePath=".beecodeai/workdir-cache.json"
              source={workdirCacheSource}
              value={workdirCacheJson}
              onSourceChange={setWorkdirCacheSource}
              onValueChange={setWorkdirCacheJson}
            />
            <SaveBlock
              error={error}
              saving={saving}
              disabled={!workspaceDirty || saving}
              onClick={submitWorkspace}
            />
          </FormCard>
        ) : isBuiltin && (builtinState === 'creating' || builtinState === 'failed') ? (
          <>
            {builtinStatusBanner(true)}
            <FormCard className="mt-4">
              <InfoRow label="类型" value={typeLabel} valueIcon={GitBranch} />
              <CardDivider />
              <InfoRow label="Gitea 仓库" value="创建后自动生成" />
              <CardDivider />
              <InfoRow label="归属团队" value={repo.teamName ?? '—'} />
              <CardDivider />
              <InfoRow label="状态" value={builtinState === 'creating' ? '创建中' : '创建失败'} />
            </FormCard>
            <p className="px-4 pt-3 text-xs leading-5 text-muted-foreground">
              {builtinState === 'creating'
                ? canGovern
                  ? '如长时间没有变化，可删除后重新创建。'
                  : '如长时间没有变化，请联系团队负责人删除后重建。'
                : canGovern
                  ? '重试不会重复创建仓库；上次已建好的部分会被复用。'
                  : '重试不会重复创建仓库；如需放弃，请联系团队负责人删除。'}
            </p>
            <p className="px-4 pb-6 pt-2 text-center text-[11px] text-muted-foreground">
              ID {repo.id}
            </p>
          </>
        ) : (
          <>
            {builtinStatusBanner(true)}
            <FormCard className="mt-4">
              <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
                <span className="text-[15px] text-muted-foreground">归属团队</span>
                <span className="ml-auto min-w-0 truncate text-[15px] text-foreground">
                  {repo.teamName ?? '—'}
                </span>
                {canGovern && (
                  <button
                    type="button"
                    onClick={openMovePicker}
                    className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-primary"
                  >
                    <ArrowLeftRight size={14} />
                    更换
                  </button>
                )}
              </div>
              <CardDivider />
              <FormField label="名称" required>
                <Input value={name} onChange={(event) => setName(event.target.value)} />
              </FormField>
              <CardDivider />
              <FormField label="描述">
                <Textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="代码库描述（可选）"
                  autoHeight
                />
              </FormField>
              <CardDivider />
              <InfoRow
                label="类型"
                value={typeLabel}
                valueIcon={isGitLike ? GitBranch : FolderOpen}
              />
              {isLocalPath && (
                <>
                  <CardDivider />
                  <FormField label="电脑" required>
                    <button
                      type="button"
                      className="w-full truncate rounded-md border border-input px-3 py-2 text-left text-sm"
                      onClick={() => setShowComputerPicker(true)}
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
                          setLocalPath(e.target.value)
                          setError('')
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
                    <FormField label="Gitea 仓库">
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1 text-scroll text-sm">
                          {repo.gitUrl ??
                            (repo.giteaRepoName ? 'Gitea 仓库不可用' : '创建后自动生成')}
                        </div>
                        {repo.gitUrl && (
                          <button
                            type="button"
                            onClick={() => void copy(repo.gitUrl ?? '')}
                            className="inline-flex shrink-0 items-center gap-1 text-xs text-primary"
                          >
                            {copied ? <Check size={12} /> : <Copy size={12} />}
                            {copied ? '已复制' : '复制地址'}
                          </button>
                        )}
                      </div>
                      <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                        由系统生成，不可修改。首次使用前需要先在 Gitea 登录一次。
                      </p>
                      <div className="mt-2 flex items-center justify-between gap-2">
                        <p className="text-xs leading-5 text-muted-foreground">
                          成员登录 Gitea 后，点此同步成员。
                        </p>
                        <button
                          type="button"
                          onClick={() => void handleProvision(false, false)}
                          disabled={provisioning}
                          className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary disabled:opacity-50"
                        >
                          {provisioning && <Loader2 size={12} className="animate-spin" />}
                          同步 Gitea 成员
                        </button>
                      </div>
                    </FormField>
                  ) : (
                    <FormField label="Git 仓库地址">
                      <div className="flex items-center gap-2">
                        <GitBranch size={16} className="shrink-0 text-muted-foreground" />
                        <Input
                          type="text"
                          value={gitUrl}
                          onChange={(e) => setGitUrl(e.target.value)}
                          placeholder="https://github.com/user/repo.git"
                          className="flex-1"
                        />
                      </div>
                    </FormField>
                  )}
                  <CardDivider />
                  <FormField label="默认分支">
                    <Input
                      type="text"
                      value={branch}
                      onChange={(e) => setBranch(e.target.value)}
                      placeholder="main"
                    />
                    {isBuiltin && (
                      <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                        修改后只影响之后启动的任务，不会修改 Gitea 仓库的默认分支。
                      </p>
                    )}
                  </FormField>
                </>
              )}
              <SaveBlock
                error={error}
                saving={saving}
                disabled={!basicDirty || saving}
                onClick={submitBasic}
              />
            </FormCard>

            {canGovern && (
              <>
                <SectionLabel>危险操作</SectionLabel>
                <div className="px-4 pb-6">
                  <Button
                    variant="outline"
                    size="lg"
                    className="w-full border-destructive/30 text-destructive"
                    onClick={() => void openDeleteSheet()}
                    disabled={deleting}
                  >
                    {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                    <Trash2 size={16} className="mr-1.5" />
                    删除代码库
                  </Button>
                </div>
              </>
            )}

            <p className="px-4 pb-6 pt-2 text-center text-[11px] text-muted-foreground">
              ID {repo.id}
            </p>
          </>
        )}
      </div>

      {teamPicker}

      <PickerModal
        visible={isLocalPath && showComputerPicker}
        title="选择电脑"
        items={computers
          .filter((computer) => computer.deletedAt === null)
          .map((computer) => ({ id: computer.id, label: computer.name }) satisfies PickerItem)}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setComputerId(item.id)
        }}
        onClose={() => setShowComputerPicker(false)}
      />

      <PickerModal
        visible={movePickerOpen}
        title="更换归属团队"
        items={teams
          .filter((team) => team.id !== repo.teamId && team.canGovern)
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

      <Drawer open={moveConfirmOpen} onOpenChange={setMoveConfirmOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>更换归属团队</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              会把「{repo.name}」和它全部任务（含已关闭）迁移到「{moveTargetName}」。
              目标团队需重新添加智能体；已分配智能体若其负责人不在目标团队将失去访问。
            </DrawerDescription>
          </DrawerHeader>
          {moveError ? (
            <div className="mx-4 mb-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
              {moveError}
            </div>
          ) : null}
          <DrawerFooter>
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
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer
        open={ownerConflict !== null}
        onOpenChange={(open) => !open && setOwnerConflict(null)}
      >
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>无法更换归属团队</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              以下开放任务的负责人不在目标团队。请先把负责人加入团队，或转交负责人后再改归属。
            </DrawerDescription>
          </DrawerHeader>
          <div className="max-h-[50vh] overflow-auto px-4">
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
          <DrawerFooter>
            <Button
              variant="primary"
              size="lg"
              onClick={() => {
                if (!ownerConflict) return
                setOwnerConflict(null)
                navigate(`/teams/${ownerConflict.teamId}/members`)
              }}
            >
              去团队成员页
            </Button>
            <Button variant="outline" size="lg" onClick={() => setOwnerConflict(null)}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={recreateConfirmOpen} onOpenChange={setRecreateConfirmOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>重新创建 Gitea 仓库</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              Gitea 仓库已被删除。重新创建会新建一个空仓库，原有提交无法恢复。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button variant="primary" size="lg" onClick={confirmRecreate} disabled={provisioning}>
              {provisioning && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              重新创建
            </Button>
            <Button variant="outline" size="lg" onClick={() => setRecreateConfirmOpen(false)}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={deleteSheetOpen} onOpenChange={setDeleteSheetOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>删除「{repo.name}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              删除后无法恢复，以下开放任务会一并关闭；历史记录仍会保留。
            </DrawerDescription>
          </DrawerHeader>
          <div className="px-4">
            <DeletionImpactList
              loading={impactLoading}
              error={impactError}
              sections={[
                {
                  title: '将关闭的开放任务',
                  items: tasksAffectedByRepo(repo.id, Object.values(taskById)),
                },
              ]}
            />
          </div>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              onClick={handleDelete}
              disabled={deleting || impactLoading || Boolean(impactError)}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}

type OwnerConflictTask = {
  id: number
  title: string
  ownerUserId: number
  ownerDisplayName: string
}

type OwnerConflict = { teamId: number; total: number; tasks: OwnerConflictTask[] }

/** 服务端 TaskOwnerNotInTeam 的 details：目标团队 + 不在团队里的开放任务负责人。 */
function parseOwnerConflict(error: unknown): OwnerConflict | null {
  if (!isSdkError(error) || error.code !== 'TaskOwnerNotInTeam') return null
  const data = error.data as
    | { teamId?: unknown; total?: unknown; tasks?: unknown }
    | null
    | undefined
  if (!data || typeof data.teamId !== 'number' || !Array.isArray(data.tasks)) return null
  const tasks = data.tasks
    .filter(
      (task): task is OwnerConflictTask =>
        Boolean(task) &&
        typeof task === 'object' &&
        typeof (task as OwnerConflictTask).id === 'number' &&
        typeof (task as OwnerConflictTask).title === 'string' &&
        typeof (task as OwnerConflictTask).ownerDisplayName === 'string',
    )
    .map((task) => ({
      id: task.id,
      title: task.title,
      ownerUserId: Number(task.ownerUserId),
      ownerDisplayName: task.ownerDisplayName,
    }))
  return {
    teamId: data.teamId,
    total: typeof data.total === 'number' ? data.total : tasks.length,
    tasks,
  }
}

function DetailTabBar({
  active,
  onChange,
}: {
  active: 'basic' | 'workspace'
  onChange: (tab: 'basic' | 'workspace') => void
}) {
  const tabs: ReadonlyArray<{ key: 'basic' | 'workspace'; label: string }> = [
    { key: 'basic', label: '基本信息' },
    { key: 'workspace', label: '工作区' },
  ]
  return (
    <div
      role="tablist"
      aria-label="代码库详情"
      className="grid shrink-0 grid-cols-2 border-b border-border px-4"
    >
      {tabs.map((tab) => {
        const isActive = active === tab.key
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.key)}
            className={cn(
              'relative inline-flex h-11 items-center justify-center text-[16px] transition-colors',
              isActive ? 'font-semibold text-foreground' : 'text-muted-foreground',
            )}
          >
            <span className="relative inline-flex h-11 items-center">
              {tab.label}
              {isActive && (
                <span
                  aria-hidden
                  className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
                />
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pt-5 pb-2 text-[13px] font-semibold text-muted-foreground">{children}</div>
  )
}

function CardDivider() {
  return <div className="mx-4 h-px bg-border" />
}

function InfoRow({
  label,
  value,
  valueIcon: ValueIcon,
}: {
  label: string
  value: string
  valueIcon?: ElementType
}) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
      <span className="text-[15px] text-muted-foreground">{label}</span>
      <span className="ml-auto flex min-w-0 items-center gap-1.5 text-[15px] text-foreground">
        {ValueIcon && <ValueIcon size={16} className="shrink-0 text-muted-foreground" />}
        {value}
      </span>
    </div>
  )
}

function SaveBlock({
  error,
  disabled,
  saving,
  onClick,
}: {
  error: string
  disabled: boolean
  saving: boolean
  onClick: () => void
}) {
  return (
    <div className="px-4 pt-1 pb-4">
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
          <span className="mt-0.5 shrink-0">⚠</span>
          <span>{error}</span>
        </div>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={onClick} disabled={disabled}>
        {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
        <Save size={16} className="mr-1.5" />
        保存
      </Button>
    </div>
  )
}

/**
 * Repo Detail/Edit Page — 代码库详情/编辑
 *
 * 表单页风格：Header + 类型显示 + 表单区域 + 底部保存按钮。
 * 根据 repoType 显示不同的字段集合。
 */

import {
  Brain,
  ChevronRight,
  FolderOpen,
  GitBranch,
  Key,
  Loader2,
  Pin,
  Save,
  Trash2,
  Users,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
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
  FormField,
  Input,
  Textarea,
} from '@/components/ui'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { tasksAffectedByRepo } from '@/services/deletion-impact'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { RepoSetupField } from './repo-setup-fields'
import { useRepoOwnedCredentials } from './use-repo-credentials'

export function RepoDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const { repos, updateRepo, removeRepo, fetchRepo, setPinned } = useRepoStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  const repo = repos.find((r) => r.id === id)

  const [name, setName] = useState(() => repo?.name ?? '')
  const [description, setDescription] = useState(() => repo?.description ?? '')
  const [gitUrl, setGitUrl] = useState(() => repo?.gitUrl ?? '')
  const [branch, setBranch] = useState(() => repo?.branch ?? '')
  const [subdirectory, setSubdirectory] = useState(() => repo?.subdirectory ?? '')
  const [localPath, setLocalPath] = useState(() => repo?.localPath ?? '')
  const [computerId, setComputerId] = useState<number | null>(() => repo?.computerId ?? null)
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [allowInitScript, setAllowInitScript] = useState(() => repo?.allowInitScript ?? false)
  const [initSource, setInitSource] = useState<'repo_file' | 'database'>(
    () => repo?.initSource ?? 'repo_file',
  )
  const [initSh, setInitSh] = useState(() => repo?.initSh ?? '')
  const [workdirCacheSource, setWorkdirCacheSource] = useState<'repo_file' | 'database'>(
    () => repo?.workdirCacheSource ?? 'repo_file',
  )
  const [workdirCacheJson, setWorkdirCacheJson] = useState(() => repo?.workdirCacheJson ?? '')
  const [saving, setSaving] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const hydratedRepoId = useRef<number | null>(null)

  // 该代码库的凭证：归属本 Repo 的凭证 + 「任务启动时自动带上」开关
  const ownedCredentials = useRepoOwnedCredentials(repo?.id)

  useEffect(() => {
    if (id) fetchRepo(id).catch(() => undefined)
  }, [fetchRepo, id])

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (repo && hydratedRepoId.current !== repo.id) {
      hydratedRepoId.current = repo.id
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

  if (!repo) {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  const isLocalPath = repo.repoType === 'local_path'
  const isGit = repo.repoType === 'git'
  const activeAgentCount = repo.agents.filter((agent) => agent.status === 'active').length

  function handleSave() {
    if (!repo) return
    // localPath 类型必须校验路径非空
    if (isLocalPath && !computerId) {
      setError('请选择 Computer')
      return
    }
    if (isLocalPath && !localPath.trim()) {
      setError('请输入本地路径')
      return
    }
    if (isGit && !gitUrl.trim()) {
      setError('请输入 Git 仓库地址')
      return
    }

    setSaving(true)
    setError('')

    const base = { name: name.trim(), description: description || undefined }

    updateRepo(
      repo.id,
      isLocalPath
        ? {
            ...base,
            computerId: computerId as number,
            localPath: localPath || null,
          }
        : isGit
          ? {
              ...base,
              gitUrl: gitUrl || undefined,
              branch: branch || undefined,
              subdirectory: subdirectory || null,
              allowInitScript,
              initSh: initSource === 'database' ? initSh : null,
              workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
            }
          : base,
    )
      .then(() => {
        // 保存后留在本页；清掉 hydration 守卫，用服务端实体重灌表单以清除 dirty
        hydratedRepoId.current = null
        toast.success('保存成功')
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : '保存失败')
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
      toast.error(e instanceof Error ? e.message : '操作失败')
    } finally {
      setPinning(false)
    }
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
        setError(e instanceof Error ? e.message : '删除失败')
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
      setImpactError(cause instanceof Error ? cause.message : '影响范围加载失败')
    } finally {
      setImpactLoading(false)
    }
  }

  const hasChanges = isLocalPath
    ? name.trim() !== repo.name ||
      computerId !== repo.computerId ||
      localPath !== (repo.localPath ?? '') ||
      description !== (repo.description ?? '')
    : isGit
      ? name.trim() !== repo.name ||
        description !== (repo.description ?? '') ||
        gitUrl !== (repo.gitUrl ?? '') ||
        branch !== repo.branch ||
        subdirectory !== (repo.subdirectory ?? '') ||
        allowInitScript !== (repo.allowInitScript ?? false) ||
        initSource !== repo.initSource ||
        (initSource === 'database' && initSh !== (repo.initSh ?? '')) ||
        workdirCacheSource !== repo.workdirCacheSource ||
        (workdirCacheSource === 'database' && workdirCacheJson !== (repo.workdirCacheJson ?? ''))
      : name.trim() !== repo.name || description !== (repo.description ?? '')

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

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="名称" required>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </FormField>

          {isLocalPath && (
            <FormField label="Computer" required>
              <button
                type="button"
                className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
                onClick={() => setShowComputerPicker(true)}
              >
                {computerId ? getComputerLabel(computerId, computers) : '选择 Computer'}
              </button>
            </FormField>
          )}

          <FormField label="类型">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              {isLocalPath ? (
                <>
                  <FolderOpen size={16} />
                  本地路径
                </>
              ) : isGit ? (
                <>
                  <GitBranch size={16} />
                  Git 仓库
                </>
              ) : (
                <>
                  <FolderOpen size={16} />
                  临时目录
                </>
              )}
            </div>
          </FormField>

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="代码库描述（可选）"
              autoHeight
            />
          </FormField>

          {isLocalPath ? (
            <FormField label="本地路径">
              <div className="flex items-center gap-2">
                <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                <Input
                  type="text"
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder="例如 C:\\work\\project 或 ~/my-project"
                  className="flex-1"
                />
              </div>
            </FormField>
          ) : isGit ? (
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

              <FormField label="工作子目录">
                <div className="space-y-1">
                  <Input
                    type="text"
                    value={subdirectory}
                    onChange={(e) => setSubdirectory(e.target.value)}
                    placeholder="留空表示仓库根目录"
                  />
                  <p className="text-xs text-muted-foreground">
                    作为 Agent 的建议工作范围；Runtime 仍从仓库根目录启动。
                  </p>
                </div>
              </FormField>

              <FormField label="初始化脚本">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm">允许执行 Repo setup（init/cache）</p>
                    <p className="text-xs text-muted-foreground">
                      开启后会执行所选来源的初始化脚本和 Workdir Cache 命令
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
                label="Workdir Cache 来源"
                filePath=".beecodeai/workdir-cache.json"
                source={workdirCacheSource}
                value={workdirCacheJson}
                onSourceChange={setWorkdirCacheSource}
                onValueChange={setWorkdirCacheJson}
              />
            </>
          ) : null}

          <FormField label="成员">
            <button
              type="button"
              onClick={() => navigate(`/repos/${repo.id}/members`)}
              className="flex w-full items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2.5 text-left active:bg-muted"
            >
              <span className="flex items-center gap-2 text-sm text-foreground">
                <Users size={16} className="text-muted-foreground" />
                {repo.members.length} 位用户 · {activeAgentCount} 个智能体
              </span>
              <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
            </button>
          </FormField>

          <FormField label="凭证">
            <button
              type="button"
              onClick={() => navigate(`/repos/${repo.id}/credentials`)}
              className="flex w-full items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2.5 text-left active:bg-muted"
            >
              <span className="flex items-center gap-2 text-sm text-foreground">
                <Key size={16} className="text-muted-foreground" />
                {ownedCredentials.loading
                  ? '加载中…'
                  : `${ownedCredentials.owned.length} 个可用凭证` +
                    (ownedCredentials.autoCount > 0
                      ? ` · ${ownedCredentials.autoCount} 个自动带上`
                      : '')}
              </span>
              <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
            </button>
            {ownedCredentials.error && (
              <p className="mt-1 text-xs text-destructive">{ownedCredentials.error}</p>
            )}
          </FormField>
        </div>

        {isLocalPath ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            Agent 从固定任务目录启动，需要操作代码时自行进入该路径。BeeCodeAI 不创建或清理该路径。
          </p>
        ) : isGit ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            Agent 会把代码克隆到固定工作目录，并从仓库根目录启动。
          </p>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            不准备代码库，Agent 直接在当前任务的临时工作目录中工作。
          </p>
        )}

        <p className="px-4 py-3 text-center text-[11px] text-muted-foreground">ID {repo.id}</p>
      </div>

      <PickerModal
        visible={isLocalPath && showComputerPicker}
        title="选择 Computer"
        items={computers
          .filter((computer) => computer.deletedAt === null)
          .map((computer) => ({ id: computer.id, label: computer.name }) satisfies PickerItem)}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setComputerId(item.id)
        }}
        onClose={() => setShowComputerPicker(false)}
      />

      <PageFooter className="space-y-2">
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => navigate(`/repos/${repo.id}/memories`)}
        >
          <Brain size={16} className="mr-1.5" />
          Repo Memory
        </Button>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleSave}
          disabled={!hasChanges || saving}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          <Save size={16} className="mr-1.5" />
          保存
        </Button>
        <Button
          variant="outline"
          size="lg"
          className="w-full border-destructive/30 text-destructive"
          onClick={() => void openDeleteSheet()}
          disabled={deleting}
        >
          {deleting && <Loader2 size={16} className="animate-spin mr-1.5" />}
          <Trash2 size={16} className="mr-1.5" />
          删除代码库
        </Button>
      </PageFooter>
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

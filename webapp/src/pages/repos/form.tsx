/**
 * RepoForm — 代码库创建/编辑共用页面
 *
 * 路由 /repos/create 与 /repos/:id 渲染同一个组件：无 id = 创建；有 id = 编辑。
 * 创建成功后会 replace 到新代码库的编辑页（同一组件），不跳列表；
 * 编辑保存后留在本页并重灌表单清除 dirty。
 *
 * 本文件只做页面壳：加载、跨分区共享的表单字段状态、Tab 与五个内容分支的分发。
 * 各分区在同目录的 repo-form-* 文件里：创建态、基本信息、工作区、只读、Gitea 状态、
 * 更换归属团队、归档删除、页面状态、展示小件。
 */
import { Pin } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import { canGovernRepo } from '@/lib/permissions'
import type { RepoType } from '@/lib/schemas/repos-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { useComputerStore } from '@/services/computer-store'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTeamStore } from '@/services/team-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { RepoFormBasicTab } from './repo-form-basic-tab'
import { RepoFormCreate } from './repo-form-create'
import { useRepoDangerZone } from './repo-form-danger-zone'
import { RepoFormGiteaNotReady, useRepoGiteaProvision } from './repo-form-gitea-status'
import { useRepoMoveTeam } from './repo-form-move-team'
import { RepoFormPageStates } from './repo-form-page-states'
import { RepoFormReadonly } from './repo-form-readonly'
import {
  DetailTabBar,
  type OwnerConflict,
  type RepoDetailTab,
  repoTypeLabel,
} from './repo-form-shared'
import { RepoFormWorkspaceTab } from './repo-form-workspace-tab'
import { RepoSyncPanel } from './repo-sync-panel'

export function RepoForm() {
  const { id: idParam } = useParams<{ id: string }>()
  const isEdit = idParam !== undefined
  const id = parsePositiveIdParam(idParam)
  const { repos, fetchRepo, setPinned } = useRepoStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const repo = isEdit ? repos.find((r) => r.id === id) : undefined
  const teams = useTeamStore((state) => state.teams)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)
  const [searchParams] = useSearchParams()
  const requestedTeamId = Number(searchParams.get('team') ?? 0)
  const runtime = useOptionalAppRuntime()
  const user = runtime?.user ?? null
  const giteaEnabled = useServerFeaturesStore((state) => state.giteaEnabled)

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
  const [activeTab, setActiveTab] = useState<RepoDetailTab>('basic')
  const [saving, setSaving] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [error, setError] = useState('')
  const [ownerConflict, setOwnerConflict] = useState<OwnerConflict | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'denied' | 'missing' | 'error'>(
    isEdit ? 'loading' : 'ready',
  )
  const [loadError, setLoadError] = useState('')

  const hydratedRepoId = useRef<number | null>(null)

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

  const canGovern = repo !== undefined && canGovernRepo(repo, teams, user)
  const archived = repo?.archivedAt != null
  // 归档即只读：恢复是唯一能改它的动作（删除仍保留在危险操作里）。
  // 能打开详情就说明当前用户是该库所属团队成员，因此编辑不再需要单独的能力字段。
  const readOnly = isEdit && repo !== undefined && archived
  const isLocalPath = repoType === 'local_path'
  const isGit = repoType === 'git'
  const isBuiltin = repoType === 'builtin_gitea'
  const isGitLike = isGit || isBuiltin
  const isEmpty = repoType === 'empty'
  const typeLabel = repoTypeLabel(repoType)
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

  const danger = useRepoDangerZone({
    repo,
    isBuiltin,
    canGovern,
    onErrorChange: setError,
  })
  const gitea = useRepoGiteaProvision({
    repo,
    builtinState,
    onErrorChange: setError,
    onSynced: syncBasicFrom,
  })
  const move = useRepoMoveTeam({
    repo,
    teams,
    user,
    basicDirty,
    workspaceDirty,
    ownerConflict,
    onOwnerConflict: setOwnerConflict,
    onClearOwnerConflict: () => setOwnerConflict(null),
    onSynced: syncBasicFrom,
  })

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
      <RepoFormCreate
        giteaEnabled={giteaEnabled}
        teams={teams}
        teamId={teamId}
        onOpenTeamPicker={() => setTeamPickerOpen(true)}
        teamPicker={teamPicker}
        name={name}
        onNameChange={setName}
        description={description}
        onDescriptionChange={setDescription}
        repoType={repoType}
        onRepoTypeChange={setRepoType}
        gitUrl={gitUrl}
        onGitUrlChange={setGitUrl}
        branch={branch}
        onBranchChange={setBranch}
        localPath={localPath}
        onLocalPathChange={setLocalPath}
        computerId={computerId}
        onComputerIdChange={setComputerId}
        computers={computers}
        showComputerPicker={showComputerPicker}
        onShowComputerPickerChange={setShowComputerPicker}
        error={error}
        onErrorChange={setError}
        saving={saving}
        onSavingChange={setSaving}
      />
    )
  }

  if (loadState === 'denied') {
    return (
      <RepoFormPageStates state="denied" loadError={loadError} onRetry={() => void loadRepo()} />
    )
  }
  if (loadState === 'missing') {
    return (
      <RepoFormPageStates state="missing" loadError={loadError} onRetry={() => void loadRepo()} />
    )
  }
  if (!repo) {
    return (
      <RepoFormPageStates
        state={loadState === 'loading' ? 'loading' : 'error'}
        loadError={loadError}
        onRetry={() => void loadRepo()}
      />
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title={repo.name}
        backButton
        rightAction={
          archived ? undefined : (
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
          )
        }
      />

      {isGitLike && !readOnly && (
        <DetailTabBar active={activeTab} onChange={setActiveTab} showSync={isBuiltin} />
      )}

      <div
        className="flex-1 overflow-auto bg-muted/30"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {readOnly ? (
          <RepoFormReadonly
            repo={repo}
            archived={archived}
            isEmpty={isEmpty}
            isLocalPath={isLocalPath}
            isBuiltin={isBuiltin}
            isGitLike={isGitLike}
            typeLabel={typeLabel}
            computers={computers}
            statusBanner={gitea.statusBanner(false)}
            restoreSection={danger.restoreSection}
            deleteSection={danger.deleteSection}
          />
        ) : isBuiltin && activeTab === 'sync' ? (
          <RepoSyncPanel key={repo.id} repoId={repo.id} />
        ) : isGitLike && activeTab === 'workspace' ? (
          <RepoFormWorkspaceTab
            repoId={repo.id}
            subdirectory={subdirectory}
            onSubdirectoryChange={setSubdirectory}
            allowInitScript={allowInitScript}
            onAllowInitScriptChange={setAllowInitScript}
            initSource={initSource}
            onInitSourceChange={setInitSource}
            initSh={initSh}
            onInitShChange={setInitSh}
            workdirCacheSource={workdirCacheSource}
            onWorkdirCacheSourceChange={setWorkdirCacheSource}
            workdirCacheJson={workdirCacheJson}
            onWorkdirCacheJsonChange={setWorkdirCacheJson}
            error={error}
            saving={saving}
            dirty={workspaceDirty}
            onSavingChange={setSaving}
            onErrorChange={setError}
            onSynced={syncWorkspaceFrom}
          />
        ) : isBuiltin && (builtinState === 'creating' || builtinState === 'failed') ? (
          <RepoFormGiteaNotReady
            repo={repo}
            state={builtinState}
            typeLabel={typeLabel}
            canGovern={canGovern}
            statusBanner={gitea.statusBanner(true)}
            archiveSection={danger.archiveSection}
            deleteSection={danger.deleteSection}
          />
        ) : (
          <>
            {gitea.statusBanner(true)}
            <RepoFormBasicTab
              repo={repo}
              name={name}
              onNameChange={setName}
              description={description}
              onDescriptionChange={setDescription}
              gitUrl={gitUrl}
              onGitUrlChange={setGitUrl}
              branch={branch}
              onBranchChange={setBranch}
              localPath={localPath}
              onLocalPathChange={setLocalPath}
              computerId={computerId}
              computers={computers}
              onShowComputerPickerChange={setShowComputerPicker}
              isLocalPath={isLocalPath}
              isBuiltin={isBuiltin}
              isGit={isGit}
              isGitLike={isGitLike}
              typeLabel={typeLabel}
              canGovern={canGovern}
              onOpenMoveTeam={move.openMovePicker}
              dirty={basicDirty}
              error={error}
              saving={saving}
              onErrorChange={setError}
              onSavingChange={setSaving}
              onOwnerConflict={setOwnerConflict}
              onSynced={syncBasicFrom}
            />
            {danger.archiveSection}
            {danger.deleteSection}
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

      {move.movePicker}
      {move.moveConfirmModal}
      {move.ownerConflictModal}
      {gitea.recreateModal}
      {danger.deleteModal}
    </PageLayout>
  )
}

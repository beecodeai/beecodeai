/**
 * TaskList — 任务列表页（首页 Tab 内容）
 *
 * 四个分组：置顶、进行中、待办、已关闭
 * 分组可折叠，置顶/进行中/待办默认展开，已关闭默认折叠
 * 置顶区域为空时不显示；重复任务回归实际状态分组。
 *
 */

import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  FolderOpen,
  ListTodo,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Wifi,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useMatch, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { BackupAlertBadge } from '@/components/backup-alert-badge'
import { ConnectionStatusText } from '@/components/connection-status-text'
import { TaskGroup } from '@/components/tasks/task-group'
import { Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer'
import { useClipboard } from '@/hooks/use-clipboard'
import { useMyComputers } from '@/hooks/use-my-computers'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { refreshAppData } from '@/services/app-data'
import { useBackupStatusStore } from '@/services/backup-status-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useSearchStore } from '@/services/search-store'
import { useTaskStore } from '@/services/task-store'
import { DEFAULT_TEAM_ID, MINE_TEAM_ID, useTeamStore } from '@/services/team-store'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'
import { aggregateComputerHealth } from './system-health'

// ---------------------------------------------------------------------------
// SetupGuide — 新用户引导（没有可用代码库或可用智能体时显示）
// ---------------------------------------------------------------------------

interface SetupGuideProps {
  /** 当前用户名下、未软删的电脑；仅用于判断没有自己电脑时改为引导添加电脑。 */
  myComputers: Computer[]
  /** 电脑与 Agent 列表是否都已加载完成；未完成不判定，避免引导闪烁。 */
  ready: boolean
  /** 首页是否已有可见任务。有任务时引导降级为准备提示，不再断言「还没有任务」。 */
  hasTasks: boolean
}

export function SetupGuide({ myComputers, ready, hasTasks }: SetupGuideProps) {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const agents = useAgentStore((s) => s.agents)

  if (!ready) return null

  const hasRepos = repos.length > 0
  // 与「创建任务」按钮同一门槛：系统里有可用智能体即可（自己的或代码库共享的都算）。
  // 不要求「自己电脑上的智能体」——没有自己电脑的普通用户也能创建任务，不该被常驻提示。
  const hasAgents = agents.length > 0
  const hasComputer = myComputers.length > 0

  if (hasRepos && hasAgents) return null

  const missing = !hasRepos ? (hasAgents ? '可用的代码库' : '可用的代码库和智能体') : '可用的智能体'

  const addRepoButton = !hasRepos && (
    <Button
      variant="outline"
      size="lg"
      className="w-full"
      onClick={() => navigate('/repos/create')}
    >
      <FolderOpen size={18} className="mr-2" />
      添加代码库
    </Button>
  )

  // 没有自己的电脑时，智能体无处可加：先引导添加电脑。
  const addAgentButton = !hasAgents && (
    <Button
      variant="outline"
      size="lg"
      className="w-full"
      onClick={() => navigate(hasComputer ? '/agents/create' : '/computers/create')}
    >
      {hasComputer ? <Bot size={18} className="mr-2" /> : <Monitor size={18} className="mr-2" />}
      {hasComputer ? '添加智能体' : '添加电脑'}
    </Button>
  )

  // 首页已有可见任务时，引导只是「个人准备未完成」的提示，不能再说「还没有任务」
  if (hasTasks) {
    return (
      <div className="mx-4 mt-3 flex flex-col items-center gap-3 rounded-2xl bg-background p-4 shadow-sm">
        <p className="text-center text-xs leading-5 text-muted-foreground">
          你还没有{missing}，添加后才能创建任务
        </p>
        {addRepoButton}
        {addAgentButton}
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center justify-center py-16 px-6 gap-3">
      <ListTodo size={40} className="text-muted-foreground/50" />
      <p className="text-muted-foreground text-sm">还没有任务</p>
      <p className="text-muted-foreground text-xs">需要先完成以下准备</p>
      {addRepoButton}
      {addAgentButton}
    </div>
  )
}

// ---------------------------------------------------------------------------
// TaskList Page
// ---------------------------------------------------------------------------

export function TaskList() {
  const navigate = useNavigate()
  // 路由参数恒为 string，必须转 number 再与 TaskConfig.id 比较，否则高亮永不出现
  const rawTaskId = useMatch('/home/tasks/:id/*')?.params.id
  const activeTaskId = rawTaskId && /^\d+$/.test(rawTaskId) ? Number(rawTaskId) : undefined
  const resetSearch = useSearchStore((state) => state.reset)
  const { getGroupedTasks, isUnread, isMentioned, triggerTask, error, errorDetail } = useTaskStore()
  const repos = useRepoStore((s) => s.repos)
  const agents = useAgentStore((s) => s.agents)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [triggeringTaskId, setTriggeringTaskId] = useState<number | null>(null)
  const [showErrorDetail, setShowErrorDetail] = useState(false)
  const myComputers = useMyComputers()
  const agentsLoaded = useAgentStore((state) => state.loaded)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  // 告警与健康轮询都只看我的电脑：别人机器异常不打扰我。
  const activeComputerIds = useMemo(
    () => myComputers.computers.map((computer) => computer.id),
    [myComputers.computers],
  )
  const systemHealth = useMemo(
    () =>
      aggregateComputerHealth(
        myComputers.computers,
        healthByComputerId,
        connectionStatus === 'connected',
      ),
    [myComputers.computers, healthByComputerId, connectionStatus],
  )

  const teams = useTeamStore((s) => s.teams)
  const activeTeamId = useTeamStore((s) => s.activeTeamId)
  const setActiveTeam = useTeamStore((s) => s.setActiveTeam)
  const getTeamTaskCount = useTeamStore((s) => s.getTeamTaskCount)
  const runtime = useAppRuntime()
  const currentUserId = runtime.user?.id
  const { copy, copied } = useClipboard()

  useEffect(() => {
    const unsub = onStatus((status: ConnectionStatus) => {
      setConnectionStatus(status)
    })
    return unsub
  }, [])

  useEffect(() => {
    if (connectionStatus !== 'connected' || activeComputerIds.length === 0) return
    void refreshComputerHealthList(activeComputerIds)
    const timer = window.setInterval(() => {
      void refreshComputerHealthList(activeComputerIds)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [activeComputerIds, connectionStatus, refreshComputerHealthList])

  // 备份角标：仅超管；只在失败/未执行时显示。与电脑健康角标并列、互不聚合。
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const backupAlert = useBackupStatusStore((state) => state.status?.alert ?? null)
  const backupEnabled = useBackupStatusStore((state) => state.enabled)
  useEffect(() => {
    if (!isSuperAdmin || !backupEnabled) return
    void useBackupStatusStore.getState().refresh()
    // 备份状态一天最多变一次：15 分钟兜底，不照搬电脑健康的 60 秒轮询。
    const timer = window.setInterval(() => {
      void useBackupStatusStore.getState().refresh()
    }, 15 * 60_000)
    return () => window.clearInterval(timer)
  }, [isSuperAdmin, backupEnabled])

  const taskById = useTaskStore((s) => s.taskById)
  // 共享的 error 也可能来自单条任务的详情/事件加载失败；只有列表本身没有任何数据时才整页报错，
  // 否则保留列表（连接状态另有指示），避免打开任务详情时把中列列表整块替换成错误页。
  const hasLoadedTasks = Object.keys(taskById).length > 0
  useTaskStore((s) => s.openTaskIds)
  useTaskStore((s) => s.closedPageIds)
  const closedTotal = useTaskStore((s) => s.closedTotal)
  const closedHasMore = useTaskStore((s) => s.closedHasMore)
  const closedLoaded = useTaskStore((s) => s.closedLoaded)
  const closedLoading = useTaskStore((s) => s.closedLoading)
  const closedError = useTaskStore((s) => s.closedError)
  const taskLoading = useTaskStore((s) => s.loading)
  const loadMoreClosedTasks = useTaskStore((s) => s.loadMoreClosedTasks)
  const loadClosedTasks = useTaskStore((s) => s.loadClosedTasks)
  const resetClosedTasks = useTaskStore((s) => s.resetClosedTasks)
  const activeTeam = teams.find((c) => c.id === activeTeamId)
  // 首屏加载中：显示加载态，不把「加载中」渲染成「我的任务为空」。
  const showInitialLoading = taskLoading && !hasLoadedTasks
  const activeTeamName = activeTeam?.name ?? '全部任务'

  // The entity/index subscriptions above make this recompute only when the visible Task set changes.
  const grouped = getGroupedTasks(activeTeamId, undefined, teams, currentUserId)
  const canCreateTask = repos.length > 0 && agents.length > 0
  const hasTasks =
    grouped.pinned.length > 0 ||
    grouped.inProgress.length > 0 ||
    grouped.backlog.length > 0 ||
    grouped.closed.length > 0 ||
    closedTotal > 0
  // 不能创建任务时由 SetupGuide 承担空态；能创建时列表自己显示「暂无任务」，避免两层叠加。

  // 激活清单变化即失效 closed 缓存：覆盖 handleSelectTeam，也覆盖 team-store
  // 自身自动切换 activeTeamId（删除/重拉清单）而不经过本函数的情况。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTeamId 只作失效触发器，effect 内不直接消费；删掉会丢「切换清单后已关闭任务仍是旧缓存」的失效路径。
  useEffect(() => {
    resetClosedTasks()
  }, [activeTeamId, resetClosedTasks])

  const handleSelectTeam = useCallback(
    (id: number) => {
      setDrawerOpen(false)
      if (id === activeTeamId) return
      // 切换清单 = 纯客户端：只切激活清单、重置 closed 缓存，重新分组渲染；不发网络请求。
      setActiveTeam(id)
      resetClosedTasks()
    },
    [activeTeamId, resetClosedTasks, setActiveTeam],
  )

  const handleLoadClosed = useCallback(() => {
    if (!closedLoaded && !closedLoading) void loadClosedTasks({ teamId: activeTeamId })
  }, [activeTeamId, closedLoaded, closedLoading, loadClosedTasks])

  const handleRetryClosed = useCallback(() => {
    void loadClosedTasks({ teamId: activeTeamId })
  }, [activeTeamId, loadClosedTasks])

  const handleTrigger = useCallback(
    async (taskId: number) => {
      try {
        setTriggeringTaskId(taskId)
        await triggerTask(taskId)
      } catch (e) {
        toast.error(getTriggerErrorMessage(e))
      } finally {
        setTriggeringTaskId(null)
      }
    },
    [triggerTask],
  )

  const handleRetry = useCallback(() => {
    void refreshAppData().catch((refreshError) => {
      console.warn('[TaskList] global App refresh failed', refreshError)
    })
  }, [])

  const handleCopyError = useCallback(() => {
    const now = new Date()
    const timeStr = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const text = `艺爪编程错误报告
时间: ${timeStr}
错误: ${error || '未知错误'}
详情:
${errorDetail || '无详细信息'}`
    void copy(text)
  }, [error, errorDetail, copy])

  return (
    <div className="flex-1 overflow-auto bg-[#f2f3f5]">
      {/* 标题栏 */}
      <div className="sticky top-0 z-10 bg-background px-4 py-3 border-b border-border">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
              <DrawerTrigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-1 hover:opacity-80 transition-opacity"
                >
                  <h1 className="text-[18px] font-bold text-foreground">{activeTeamName}</h1>
                  <ChevronDown size={18} className="text-muted-foreground" />
                </button>
              </DrawerTrigger>
              <DrawerContent>
                <DrawerTitle className="sr-only">切换清单</DrawerTitle>
                <DrawerDescription className="sr-only">选择一个清单查看对应任务</DrawerDescription>
                <div className="min-h-0 flex-1 overflow-auto">
                  {teams.map((team) => {
                    const count = getTeamTaskCount(team.id, taskById, currentUserId)
                    const isActive = team.id === activeTeamId
                    return (
                      <button
                        type="button"
                        key={team.id}
                        className="flex items-center justify-between w-full px-4 py-3 text-left hover:bg-accent transition-colors"
                        onClick={() => handleSelectTeam(team.id)}
                      >
                        <div className="flex items-center gap-3">
                          {isActive ? (
                            <Check size={18} className="text-primary" />
                          ) : (
                            <span className="w-[18px]" />
                          )}
                          <span
                            className={
                              isActive ? 'font-semibold text-foreground' : 'text-foreground'
                            }
                          >
                            {team.name}
                          </span>
                        </div>
                        <span className="text-sm text-muted-foreground">{count}</span>
                      </button>
                    )
                  })}
                </div>
                <DrawerFooter>
                  <Button
                    variant="outline"
                    className="w-full"
                    onClick={() => {
                      setDrawerOpen(false)
                      navigate('/teams/create')
                    }}
                  >
                    <Plus size={16} className="mr-2" />
                    创建清单
                  </Button>
                </DrawerFooter>
              </DrawerContent>
            </Drawer>
            <ConnectionStatusText status={connectionStatus} />
            {systemHealth && (
              <button
                type="button"
                onClick={() =>
                  navigate(
                    systemHealth.computerIds.length === 1
                      ? `/resources/${systemHealth.computerIds[0]}`
                      : '/computers',
                    // 单台电脑直达其资源监控页，返回键回首页；多台异常进统一电脑列表
                    systemHealth.computerIds.length === 1
                      ? { state: { returnTo: '/home' } }
                      : undefined,
                  )
                }
                className={systemHealth.level === 'busy' ? 'text-yellow-500' : 'text-destructive'}
                aria-label={systemHealth.text}
              >
                <AlertTriangle size={14} />
              </button>
            )}
            <BackupAlertBadge
              alert={isSuperAdmin ? backupAlert : null}
              onClick={() => navigate('/backup-status')}
            />
          </div>
          <div className="flex items-center gap-1">
            {repos.length > 0 && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="搜索任务"
                className="rounded-full"
                onClick={() => {
                  resetSearch()
                  navigate('/home/search')
                }}
              >
                <Search size={20} />
              </Button>
            )}
            {canCreateTask && (
              <Button
                variant="primary"
                size="icon"
                aria-label="创建任务"
                className="rounded-full"
                onClick={() => navigate('/home/tasks/create')}
              >
                <Plus size={20} />
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* 团队 chip：横滑，只算未关闭；＋ 新建团队 */}
      <div className="sticky top-[57px] z-10 flex gap-2 overflow-x-auto border-b border-border bg-background px-4 py-2">
        {[
          { id: MINE_TEAM_ID, name: '我的' },
          { id: DEFAULT_TEAM_ID, name: '全部任务' },
          ...teams,
        ].map((chip) => {
          const isActive = chip.id === activeTeamId
          const count = getTeamTaskCount(chip.id, taskById, currentUserId)
          return (
            <button
              type="button"
              key={chip.id}
              aria-pressed={isActive}
              onClick={() => handleSelectTeam(chip.id)}
              className={`flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[13px] ${
                isActive
                  ? 'bg-primary font-medium text-primary-foreground'
                  : 'bg-muted text-foreground'
              }`}
            >
              <span>{chip.name}</span>
              <span className={isActive ? 'text-primary-foreground/80' : 'text-muted-foreground'}>
                {count}
              </span>
            </button>
          )
        })}
        <button
          type="button"
          aria-label="创建团队"
          onClick={() => navigate('/teams/create')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
        >
          <Plus size={16} />
        </button>
      </div>

      {/* 内容区 */}
      {error && !hasLoadedTasks ? (
        // 错误状态
        <div className="flex flex-col items-center justify-center py-16 px-6 gap-4">
          <div className="w-16 h-16 rounded-full bg-destructive/10 flex items-center justify-center">
            <AlertCircle size={32} className="text-destructive" />
          </div>
          <div className="text-center">
            <p className="text-foreground font-medium mb-1">无法连接到服务器</p>
            <p className="text-muted-foreground text-sm">请检查服务器是否正在运行</p>
          </div>

          {/* 详细错误信息 */}
          {errorDetail && (
            <div className="w-full max-w-sm">
              <button
                type="button"
                className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
                onClick={() => setShowErrorDetail(!showErrorDetail)}
              >
                <ChevronRight
                  size={14}
                  className={`transition-transform ${showErrorDetail ? 'rotate-90' : ''}`}
                />
                <span>查看详细错误信息</span>
              </button>
              {showErrorDetail && (
                <div className="mt-2 p-3 bg-muted rounded-lg text-xs text-muted-foreground font-mono whitespace-pre-wrap break-all max-h-48 overflow-auto">
                  {errorDetail}
                </div>
              )}
            </div>
          )}

          {/* 操作按钮 */}
          <div className="flex flex-col gap-2 w-full max-w-sm mt-2">
            <Button variant="primary" size="lg" className="w-full" onClick={handleRetry}>
              <RefreshCw size={16} className="mr-2" />
              重试连接
            </Button>
            <div className="flex gap-2">
              <Button variant="outline" size="lg" className="flex-1" onClick={handleCopyError}>
                <Clipboard size={16} className="mr-2" />
                {copied ? '已复制' : '复制错误信息'}
              </Button>
              <Button
                variant="outline"
                size="lg"
                className="flex-1"
                onClick={() => navigate('/computers')}
              >
                <Wifi size={16} className="mr-2" />
                重新配置
              </Button>
            </div>
          </div>
        </div>
      ) : (
        // 正常状态
        <>
          {showInitialLoading && (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
              <RefreshCw size={16} className="animate-spin" />
              正在加载任务…
            </div>
          )}

          {!showInitialLoading && (
            <>
              {/* 新用户引导 */}
              <SetupGuide
                myComputers={myComputers.computers}
                ready={myComputers.loaded && agentsLoaded}
                hasTasks={hasTasks}
              />

              {/* Task 分组列表 */}
              {canCreateTask && (
                <div className="py-2">
                  {grouped.pinned.length > 0 && (
                    <TaskGroup
                      title="置顶"
                      count={grouped.pinned.length}
                      tasks={grouped.pinned}
                      defaultOpen
                      isUnread={(task) => isUnread(task.id)}
                      isMentioned={(task) => isMentioned(task.id)}
                      onTrigger={handleTrigger}
                      onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
                      triggeringTaskId={triggeringTaskId}
                      activeTaskId={activeTaskId}
                    />
                  )}

                  <TaskGroup
                    title="进行中"
                    count={grouped.inProgress.length}
                    tasks={grouped.inProgress}
                    defaultOpen
                    isUnread={(task) => isUnread(task.id)}
                    isMentioned={(task) => isMentioned(task.id)}
                    onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
                    onTrigger={handleTrigger}
                    triggeringTaskId={triggeringTaskId}
                    activeTaskId={activeTaskId}
                  />
                  <TaskGroup
                    title="待办"
                    count={grouped.backlog.length}
                    tasks={grouped.backlog}
                    defaultOpen
                    isUnread={(task) => isUnread(task.id)}
                    isMentioned={(task) => isMentioned(task.id)}
                    onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
                    onTrigger={handleTrigger}
                    triggeringTaskId={triggeringTaskId}
                    activeTaskId={activeTaskId}
                  />
                  {/* closed 未加载前不显示数字（0 会误导）；展开后为服务端 total。 */}
                  <TaskGroup
                    key={activeTeamId}
                    title="已关闭"
                    count={closedLoaded ? closedTotal : undefined}
                    tasks={grouped.closed}
                    defaultOpen={false}
                    isUnread={(task) => isUnread(task.id)}
                    isMentioned={(task) => isMentioned(task.id)}
                    onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
                    onTrigger={handleTrigger}
                    triggeringTaskId={triggeringTaskId}
                    activeTaskId={activeTaskId}
                    hasMore={closedHasMore}
                    onLoadMore={() => void loadMoreClosedTasks()}
                    onOpen={handleLoadClosed}
                    loading={closedLoading}
                    error={closedError}
                    onRetry={handleRetryClosed}
                  />

                  {/* 空状态（有项目和 Agent 但没有任务时显示） */}
                  {grouped.pinned.length === 0 &&
                    grouped.inProgress.length === 0 &&
                    grouped.backlog.length === 0 &&
                    grouped.closed.length === 0 && (
                      <div className="flex flex-col items-center justify-center py-16 px-6 gap-3">
                        <ListTodo size={40} className="text-muted-foreground/50" />
                        <p className="text-muted-foreground text-sm">
                          {!closedLoaded
                            ? '暂无进行中的任务，可展开「已关闭」查看历史'
                            : activeTeamId === MINE_TEAM_ID
                              ? '我的任务为空'
                              : '暂无任务'}
                        </p>
                        {activeTeamId === MINE_TEAM_ID ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handleSelectTeam(DEFAULT_TEAM_ID)}
                          >
                            查看全部任务
                          </Button>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => navigate('/home/tasks/create')}
                          >
                            创建任务
                          </Button>
                        )}
                      </div>
                    )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}

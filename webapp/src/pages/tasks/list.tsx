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
  AtSign,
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
import { AnnouncementBanner } from '@/components/announcement-banner'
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useClipboard } from '@/hooks/use-clipboard'
import { useCreateTaskEntry } from '@/hooks/use-create-task-entry'
import { useIsDesktop } from '@/hooks/use-media-query'
import { useMyComputers } from '@/hooks/use-my-computers'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts'
import { useTeamsWithUnreadMentions } from '@/hooks/use-teams-with-unread-mentions'
import { isRepoSelectable } from '@/lib/repo-source.js'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { serverHealthState } from '@/lib/sdk/modules/server'
import { serverHealthMessage } from '@/lib/server-health-copy'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import { cn } from '@/lib/utils'
import { onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { refreshAppData } from '@/services/app-data'
import { useComputerStore } from '@/services/computer-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { hasLocalRuntime, isLocalServerUrl } from '@/services/local-runtime'
import { useRepoStore } from '@/services/repo-store'
import { useSearchStore } from '@/services/search-store'
import { useServerHealthStore } from '@/services/server-health-store'
import { getServerUrl } from '@/services/server-url'
import { useTaskStore } from '@/services/task-store'
import {
  DEFAULT_TEAM_ID,
  DEFAULT_TEAM_NAME,
  MINE_TEAM_ID,
  MINE_TEAM_NAME,
  useTeamStore,
} from '@/services/team-store'
import { UNREAD_COLOR } from '@/utils/task-status-colors'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'
import { aggregateComputerHealth } from './system-health'

// ---------------------------------------------------------------------------
// UnreadMentionMark — 未读 @ 标记（首页「别处有 @」或团队列表里「这个团队有 @」）
// ---------------------------------------------------------------------------

interface UnreadMentionMarkProps {
  label: string
  testId: string
  className?: string
  /** 光学对齐：中文字形视觉中心比行盒中心高，按所在文字的字号/字重上移不同距离。 */
  iconClassName?: string
}

/** 只表示「有未读 @」，不显示数量。 */
function UnreadMentionMark({ label, testId, className, iconClassName }: UnreadMentionMarkProps) {
  return (
    <span
      role="img"
      data-testid={testId}
      aria-label={label}
      className={cn('flex shrink-0 items-center leading-none', className)}
      style={{ color: UNREAD_COLOR }}
    >
      <AtSign size={14} aria-hidden="true" className={cn('relative', iconClassName)} />
    </span>
  )
}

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

  // 已归档的库不算「可用代码库」：它们不能再用来建任务。
  const hasRepos = repos.some((repo) => isRepoSelectable(repo))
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
  const openCreateTask = useCreateTaskStore((state) => state.openCreateTask)
  // 路由参数恒为 string，必须转 number 再与 TaskConfig.id 比较，否则高亮永不出现
  const rawTaskId = useMatch('/home/tasks/:id/*')?.params.id
  const activeTaskId = rawTaskId && /^\d+$/.test(rawTaskId) ? Number(rawTaskId) : undefined
  const resetSearch = useSearchStore((state) => state.reset)
  const { getGroupedTasks, isUnread, isMentioned, triggerTask, error, errorDetail } = useTaskStore()
  const repos = useRepoStore((s) => s.repos)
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

  const desktop = useIsDesktop()
  const teams = useTeamStore((s) => s.teams)
  const activeTeamId = useTeamStore((s) => s.activeTeamId)
  const setActiveTeam = useTeamStore((s) => s.setActiveTeam)
  const getTeamTaskCount = useTeamStore((s) => s.getTeamTaskCount)
  const teamCounts = useTeamOpenTaskCounts()
  const sortedTeams = useMemo(
    () => sortTeamsByOpenTaskCount(teams, teamCounts),
    [teams, teamCounts],
  )
  const switchableTeams = useMemo(
    () => [
      { id: MINE_TEAM_ID, name: MINE_TEAM_NAME },
      { id: DEFAULT_TEAM_ID, name: DEFAULT_TEAM_NAME },
      ...sortedTeams,
    ],
    [sortedTeams],
  )
  const teamsWithUnreadMentions = useTeamsWithUnreadMentions()
  // 顶栏 @ 只提示「当前列表里看不到的未读 @」：
  // - 具体团队：别的团队有未读 @（当前团队的由下面的任务列表承担，不重复）；
  // - 我的任务 / 全部任务：列表里已经是全部可见任务（被 @ 会自动关注），没有「看不到的」，不亮。
  const hasUnreadMentionElsewhere = useMemo(() => {
    if (activeTeamId === MINE_TEAM_ID || activeTeamId === DEFAULT_TEAM_ID) return false
    for (const teamId of teamsWithUnreadMentions) if (teamId !== activeTeamId) return true
    return false
  }, [activeTeamId, teamsWithUnreadMentions])
  const runtime = useAppRuntime()
  const currentUserId = runtime.user?.id
  const serverHealth = useServerHealthStore((state) => state.health)
  const serverUnready = serverHealth !== null && serverHealthState(serverHealth) !== 'ready'
  const canOpenLocal = hasLocalRuntime() && isLocalServerUrl(getServerUrl())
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
  const activeTeamName =
    activeTeamId === MINE_TEAM_ID
      ? MINE_TEAM_NAME
      : activeTeamId === DEFAULT_TEAM_ID
        ? '全部任务'
        : (activeTeam?.name ?? '全部任务')

  // The entity/index subscriptions above make this recompute only when the visible Task set changes.
  const grouped = getGroupedTasks(activeTeamId, undefined, teams, currentUserId)
  // 可用性判据与 Tab 栏入口共用一处；入口放在 Tab 栏时，标题栏不再渲染 +（单入口）。
  const { canCreate: canCreateTask, tabBarEntry } = useCreateTaskEntry()
  const hasTasks =
    grouped.pinned.length > 0 ||
    grouped.inProgress.length > 0 ||
    grouped.backlog.length > 0 ||
    grouped.closed.length > 0 ||
    closedTotal > 0
  // 不能创建任务时由 SetupGuide 承担空态；能创建时列表自己显示「暂无任务」，避免两层叠加。

  // 激活团队变化即失效 closed 缓存：覆盖 handleSelectTeam，也覆盖 team-store
  // 自身自动切换 activeTeamId（删除/重拉团队）而不经过本函数的情况。
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeTeamId 只作失效触发器，effect 内不直接消费；删掉会丢「切换团队后已关闭任务仍是旧缓存」的失效路径。
  useEffect(() => {
    resetClosedTasks()
  }, [activeTeamId, resetClosedTasks])

  const handleSelectTeam = useCallback(
    (id: number) => {
      setDrawerOpen(false)
      if (id === activeTeamId) return
      // 切换团队 = 纯客户端：只切激活团队、重置 closed 缓存，重新分组渲染；不发网络请求。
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

  // 桌面 Popover / 手机 Drawer 共用同一个触发按钮：标记只在一处渲染，不会两端漂移。
  const teamTrigger = (
    <button
      type="button"
      title={activeTeamName}
      className="flex min-w-0 items-center gap-1 hover:opacity-80 transition-opacity"
    >
      <h1 className="min-w-0 truncate text-[18px] font-bold text-foreground">{activeTeamName}</h1>
      {hasUnreadMentionElsewhere && (
        <UnreadMentionMark
          label="其他团队有未读 @"
          testId="home-elsewhere-mention"
          className="mr-1"
          iconClassName="-top-px"
        />
      )}
      <ChevronDown size={18} className="shrink-0 text-muted-foreground" />
    </button>
  )

  // 团队列表内容是同一份：桌面浮层用紧凑行，手机抽屉用列表行。
  const renderTeamRows = (variant: 'menu' | 'sheet') =>
    switchableTeams.map((team) => {
      const count =
        team.id < 0
          ? getTeamTaskCount(team.id, taskById, currentUserId)
          : (teamCounts.get(team.id) ?? 0)
      const hasTeamUnreadMention = team.id > 0 && teamsWithUnreadMentions.has(team.id)
      const isActive = team.id === activeTeamId
      return (
        <button
          type="button"
          key={team.id}
          className={
            variant === 'menu'
              ? 'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[14px] transition-colors hover:bg-muted'
              : 'flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-accent'
          }
          onClick={() => handleSelectTeam(team.id)}
        >
          <span className="flex min-w-0 items-center gap-2">
            {isActive ? (
              <Check size={16} className="text-primary" />
            ) : (
              <span className={`shrink-0 ${variant === 'menu' ? 'w-4' : 'w-[18px]'}`} />
            )}
            {/* 名称单行横向滚动：不折行、不截断，长名不会把行高撑开。 */}
            <span
              className={cn(
                'text-scroll',
                isActive ? 'font-semibold text-foreground' : 'text-foreground',
              )}
            >
              {team.name}
            </span>
            {hasTeamUnreadMention && (
              <UnreadMentionMark
                label="有未读 @"
                testId={`team-unread-mention-${team.id}`}
                iconClassName={variant === 'menu' ? '-top-px' : '-top-0.5'}
              />
            )}
          </span>
          <span className="text-sm text-muted-foreground">{count}</span>
        </button>
      )
    })

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#f2f3f5]">
      {/* 标题栏 */}
      <div
        data-testid="task-list-header"
        className="shrink-0 bg-background px-4 py-3 border-b border-border"
      >
        <div className="flex items-center justify-between">
          <div className="flex min-w-0 items-center gap-2">
            {desktop ? (
              <Popover open={drawerOpen} onOpenChange={setDrawerOpen}>
                <PopoverTrigger asChild>{teamTrigger}</PopoverTrigger>
                {/* 列表只保留一个滚动区（外壳已撑到可用高度、上限 512），创建团队固定底部。 */}
                <PopoverContent className="w-64 overflow-hidden p-0">
                  <div className="min-h-0 flex-1 overflow-y-auto py-1">
                    {renderTeamRows('menu')}
                  </div>
                  <div className="shrink-0 border-t border-border p-1">
                    <button
                      type="button"
                      className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-[14px] text-foreground transition-colors hover:bg-muted"
                      onClick={() => {
                        setDrawerOpen(false)
                        navigate('/teams/create')
                      }}
                    >
                      <Plus size={16} />
                      创建团队
                    </button>
                  </div>
                </PopoverContent>
              </Popover>
            ) : (
              <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
                <DrawerTrigger asChild>{teamTrigger}</DrawerTrigger>
                <DrawerContent>
                  <DrawerTitle className="sr-only">切换团队</DrawerTitle>
                  <DrawerDescription className="sr-only">
                    选择一个团队查看对应任务
                  </DrawerDescription>
                  <div className="min-h-0 flex-1 overflow-auto">{renderTeamRows('sheet')}</div>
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
                      创建团队
                    </Button>
                  </DrawerFooter>
                </DrawerContent>
              </Drawer>
            )}
            <ConnectionStatusText status={connectionStatus} />
            {serverUnready && canOpenLocal && (
              // 本机服务自己没就绪（数据库连不上 / 初始化失败）时，给一个直接进本机页的入口：
              // 那里能看到具体是哪一项、以及重试。远程服务器不给这个入口（点进去是别人的本机页）。
              <button
                type="button"
                onClick={() => navigate('/local')}
                className="text-destructive"
                aria-label={serverHealth ? serverHealthMessage(serverHealth) : '本机服务异常'}
              >
                <AlertTriangle size={14} />
              </button>
            )}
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
          </div>
          <div className="flex shrink-0 items-center gap-2">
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
            {canCreateTask && !tabBarEntry && (
              <Button
                variant="primary"
                size="icon"
                aria-label="新建任务 (C)"
                aria-keyshortcuts="C"
                title="新建任务 (C)"
                className="rounded-full"
                onClick={openCreateTask}
              >
                <Plus size={20} />
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* 内容区：只有卡片区滚动，标题栏不参与滚动 */}
      <div data-testid="task-list-scroller" className="min-h-0 flex-1 overflow-auto">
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
                    {hasTasks && <AnnouncementBanner />}
                    {grouped.pinned.length > 0 && (
                      <TaskGroup
                        title="置顶"
                        count={grouped.pinned.length}
                        tasks={grouped.pinned}
                        timeBasis="read"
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
                      timeBasis="read"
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
                      timeBasis="activity"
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
                      timeBasis="activity"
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
                            <Button variant="outline" size="sm" onClick={openCreateTask}>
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
    </div>
  )
}

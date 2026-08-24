/**
 * TaskList — 任务列表页（首页 Tab 内容）
 *
 * 四个分组：重复任务、进行中、待办、已关闭
 * 分组可折叠，重复任务/进行中/待办默认展开，已关闭默认折叠
 * 重复任务区域为空时不显示。
 *
 * Comment preview (v4.3)：从 taskStore.eventLogs 派生最后一条 comment，
 * 不再使用 mock-preview。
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
  Plus,
  RefreshCw,
  Search,
  Wifi,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ConnectionStatusText } from '@/components/connection-status-text'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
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
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { ConnectionStatus } from '@/lib/sdk'
import { onStatus } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { refreshAppData } from '@/services/app-data'
import { useCollectionStore } from '@/services/collection-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { useSearchStore } from '@/services/search-store'
import { useTaskStore } from '@/services/task-store'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'
import { aggregateComputerHealth } from './system-health'

// ---------------------------------------------------------------------------
// SetupGuide — 新用户引导（没有项目或 Agent 时显示）
// ---------------------------------------------------------------------------

function SetupGuide() {
  const navigate = useNavigate()
  const repos = useRepoStore((s) => s.repos)
  const agents = useAgentStore((s) => s.agents)

  const hasRepos = repos.length > 0
  const hasAgents = agents.length > 0

  if (hasRepos && hasAgents) return null

  return (
    <div className="flex flex-col items-center justify-center py-16 px-6 gap-3">
      <ListTodo size={40} className="text-muted-foreground/50" />
      <p className="text-muted-foreground text-sm">还没有任务</p>
      <p className="text-muted-foreground text-xs">需要先完成以下准备</p>

      {!hasRepos && (
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => navigate('/repos/create')}
        >
          <FolderOpen size={18} className="mr-2" />
          添加项目
        </Button>
      )}

      {!hasAgents && (
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => navigate('/agents/create')}
        >
          <Bot size={18} className="mr-2" />
          添加 Agent
        </Button>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// RecurringSection — 重复任务区域（可折叠，复用 TaskGroup 视觉风格）
// ---------------------------------------------------------------------------

interface RecurringSectionProps {
  tasks: TaskConfig[]
  isUnread: (task: TaskConfig) => boolean
  commentPreviews: (task: TaskConfig) => string | null
  onTrigger: (taskId: number) => void
  onClickTask: (task: TaskConfig) => void
  triggeringTaskId?: number | null
}

function RecurringSection({
  tasks,
  isUnread,
  commentPreviews,
  onTrigger,
  onClickTask,
  triggeringTaskId,
}: RecurringSectionProps) {
  const [open, setOpen] = useState(true)
  const Icon = open ? ChevronDown : ChevronRight

  return (
    <div className="mx-3 mb-3 rounded-2xl bg-white overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center justify-between w-full px-4 py-3 active:bg-slate-50 transition-colors duration-100"
      >
        <span className="text-[15px] font-semibold text-slate-900">重复任务</span>
        <div className="flex items-center gap-1.5 text-slate-400">
          <span className="text-[14px] font-medium">{tasks.length}</span>
          <Icon size={16} />
        </div>
      </button>

      {open && tasks.length > 0 && (
        <div>
          {tasks.map((task, index) => (
            <div key={task.id} className={index !== 0 ? 'border-t border-slate-100' : undefined}>
              <RecurringTaskCard
                task={task}
                isUnread={isUnread(task)}
                commentPreview={commentPreviews(task)}
                onTrigger={onTrigger}
                onClickTask={onClickTask}
                triggering={triggeringTaskId === task.id}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// TaskList Page
// ---------------------------------------------------------------------------

export function TaskList() {
  const navigate = useNavigate()
  const resetSearch = useSearchStore((state) => state.reset)
  const { getGroupedTasks, isUnread, triggerTask, error, errorDetail } = useTaskStore()
  const repos = useRepoStore((s) => s.repos)
  const agents = useAgentStore((s) => s.agents)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [triggeringTaskId, setTriggeringTaskId] = useState<number | null>(null)
  const [showErrorDetail, setShowErrorDetail] = useState(false)
  const computers = useComputerStore((state) => state.computers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)
  const refreshComputerHealthList = useComputerStore((state) => state.refreshComputerHealthList)
  const activeComputerIds = useMemo(
    () =>
      computers.filter((computer) => computer.deletedAt === null).map((computer) => computer.id),
    [computers],
  )
  const systemHealth = useMemo(
    () => aggregateComputerHealth(computers, healthByComputerId, connectionStatus === 'connected'),
    [computers, healthByComputerId, connectionStatus],
  )

  const collections = useCollectionStore((s) => s.collections)
  const activeCollectionId = useCollectionStore((s) => s.activeCollectionId)
  const setActiveCollection = useCollectionStore((s) => s.setActiveCollection)
  const getCollectionTaskCount = useCollectionStore((s) => s.getCollectionTaskCount)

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

  const tasks = useTaskStore((s) => s.tasks)
  // 订阅 eventLogs 变化，确保评论更新时 Comment Preview 重算
  const eventLogs = useTaskStore((s) => s.eventLogs)
  const activeCollection = collections.find((c) => c.id === activeCollectionId)
  const activeCollectionName = activeCollection?.name ?? '全部任务'

  // 显式把 tasks 传入 getGroupedTasks，既让 useMemo 在 store 内任务变化时重算，
  // 也让 biome 的 useExhaustiveDependencies 能识别依赖。
  // 之前遗漏 tasks 导致创建/关闭/状态更新后首页不刷新。
  const grouped = useMemo(
    () => getGroupedTasks(activeCollectionId, tasks, collections),
    [getGroupedTasks, activeCollectionId, tasks, collections],
  )
  const canCreateTask = repos.length > 0 && agents.length > 0

  const handleSelectCollection = useCallback(
    (id: number) => {
      setActiveCollection(id)
      setDrawerOpen(false)
    },
    [setActiveCollection],
  )

  const handleTrigger = useCallback(
    async (taskId: number) => {
      try {
        setTriggeringTaskId(taskId)
        await triggerTask(taskId)
        toast.success('已触发')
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

  const handleCopyError = useCallback(async () => {
    const now = new Date()
    const timeStr = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const text = `BeeCodeAI 错误报告
时间: ${timeStr}
错误: ${error || '未知错误'}
详情:
${errorDetail || '无详细信息'}`
    try {
      await navigator.clipboard.writeText(text)
      toast.success('错误信息已复制')
    } catch {
      toast.error('复制失败，请手动复制')
    }
  }, [error, errorDetail])

  // Comment preview 派生函数：从已订阅的 eventLogs 取最后一条 comment
  const getCommentPreview = useCallback(
    (task: TaskConfig): string | null => {
      const logs = eventLogs[task.id] ?? []
      for (let i = logs.length - 1; i >= 0; i--) {
        const ev = logs[i]
        if (
          (ev.type === 'comment' ||
            ev.type === 'auto_follow_up' ||
            ev.type === 'pull_request_merged' ||
            ev.type === 'workflow_action') &&
          ev.content
        )
          return ev.content.slice(0, 80)
      }
      return null
    },
    [eventLogs],
  )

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
                  <h1 className="text-[18px] font-bold text-foreground">{activeCollectionName}</h1>
                  <ChevronDown size={18} className="text-muted-foreground" />
                </button>
              </DrawerTrigger>
              <DrawerContent>
                <DrawerTitle className="sr-only">切换清单</DrawerTitle>
                <DrawerDescription className="sr-only">选择一个清单查看对应任务</DrawerDescription>
                <div className="min-h-0 flex-1 overflow-auto">
                  {collections.map((collection) => {
                    const count = getCollectionTaskCount(collection.id, tasks)
                    const isActive = collection.id === activeCollectionId
                    return (
                      <button
                        type="button"
                        key={collection.id}
                        className="flex items-center justify-between w-full px-4 py-3 text-left hover:bg-accent transition-colors"
                        onClick={() => handleSelectCollection(collection.id)}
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
                            {collection.name}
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
                      navigate('/collections/create')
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
                      : '/resources',
                    // 单台电脑直达其资源监控页，返回键回首页；多台异常进监控列表
                    systemHealth.computerIds.length === 1
                      ? { state: { returnTo: '/home' } }
                      : undefined,
                  )
                }
                className={[
                  systemHealth.level === 'busy' ? 'text-yellow-500' : 'text-destructive',
                  systemHealth.lastKnown ? 'opacity-50' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-label={`${systemHealth.lastKnown ? '上次状态：' : ''}${systemHealth.text}`}
              >
                <AlertTriangle size={14} />
              </button>
            )}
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

      {/* 内容区 */}
      {error ? (
        // 错误状态
        <div className="flex flex-col items-center justify-center py-16 px-6 gap-4">
          <div className="w-16 h-16 rounded-full bg-destructive/10 flex items-center justify-center">
            <AlertCircle size={32} className="text-destructive" />
          </div>
          <div className="text-center">
            <p className="text-foreground font-medium mb-1">无法连接到 Server 服务</p>
            <p className="text-muted-foreground text-sm">请检查 Server 是否正在运行</p>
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
                复制错误信息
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
          {/* 新用户引导 */}
          <SetupGuide />

          {/* Task 分组列表 */}
          {canCreateTask && (
            <div className="py-2">
              {/* 重复任务区域 */}
              {grouped.recurring.length > 0 && (
                <RecurringSection
                  tasks={grouped.recurring}
                  isUnread={(task) => isUnread(task.id)}
                  commentPreviews={getCommentPreview}
                  onTrigger={handleTrigger}
                  onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
                  triggeringTaskId={triggeringTaskId}
                />
              )}

              <TaskGroup
                title="进行中"
                count={grouped.inProgress.length}
                tasks={grouped.inProgress}
                defaultOpen
                isUnread={(task) => isUnread(task.id)}
                commentPreviews={getCommentPreview}
                onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
              />
              <TaskGroup
                title="待办"
                count={grouped.backlog.length}
                tasks={grouped.backlog}
                defaultOpen
                isUnread={(task) => isUnread(task.id)}
                commentPreviews={getCommentPreview}
                onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
              />
              <TaskGroup
                title="已关闭"
                count={grouped.closed.length}
                tasks={grouped.closed}
                defaultOpen={false}
                isUnread={(task) => isUnread(task.id)}
                commentPreviews={getCommentPreview}
                onClickTask={(task) => navigate(`/home/tasks/${task.id}`)}
              />

              {/* 空状态（有项目和 Agent 但没有任务时显示） */}
              {grouped.recurring.length === 0 &&
                grouped.inProgress.length === 0 &&
                grouped.backlog.length === 0 &&
                grouped.closed.length === 0 && (
                  <div className="flex flex-col items-center justify-center py-16 px-6 gap-3">
                    <ListTodo size={40} className="text-muted-foreground/50" />
                    <p className="text-muted-foreground text-sm">暂无任务</p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => navigate('/home/tasks/create')}
                    >
                      创建任务
                    </Button>
                  </div>
                )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

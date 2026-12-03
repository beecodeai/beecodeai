/**
 * TaskFormPage — 任务编辑（/home/tasks/:id/edit）。
 *
 * 创建任务不再走页面：由应用壳层的 CreateTaskDialog 覆盖当前界面。
 */
import { Loader2 } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskDetailSettings } from '@/components/tasks/task-detail-settings.js'
import { Button } from '@/components/ui/index.js'
import {
  countTaskActivity,
  isTaskRunning,
  type TaskLifecycle,
  taskLifecycle,
  taskRepoLockReason,
} from '@/lib/task-state.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useTeamStore } from '@/services/team-store.js'
import { parseTaskIdParam } from '@/utils/task-id'

export function TaskFormPage() {
  const { id: idParam } = useParams<{ id: string }>()
  const taskId = parseTaskIdParam(idParam)
  const navigate = useNavigate()
  const previousLifecycleRef = useRef<{ taskId: number; lifecycle: TaskLifecycle } | null>(null)
  const localPermanentCloseRef = useRef(false)

  const { repos, fetchRepos, loading: reposLoading } = useRepoStore()
  const { teams, fetchTeams } = useTeamStore()
  const { agents, fetchAgents } = useAgentStore()
  const loadTask = useTaskStore((state) => state.loadTask)
  const task = useTaskStore((state) => (taskId !== undefined ? state.taskById[taskId] : undefined))
  const eventsForTask = useTaskStore((state) =>
    taskId !== undefined ? state.eventLogs[taskId] : undefined,
  )

  const fetchSessions = useSessionStore((state) => state.fetchSessions)
  const sessionsLoaded = useSessionStore((state) =>
    taskId !== undefined ? state.loadedTaskIds[taskId] === true : false,
  )
  const sessionsError = useSessionStore((state) =>
    taskId !== undefined ? state.taskErrors[taskId] : undefined,
  )
  const sessionCount = useSessionStore((state) =>
    taskId !== undefined ? (state.sessionIdsByTask[taskId]?.length ?? 0) : 0,
  )

  useEffect(() => {
    void fetchRepos()
    void fetchAgents()
    void fetchTeams()
  }, [fetchRepos, fetchAgents, fetchTeams])

  const detailReady = task?.description !== undefined && eventsForTask !== undefined
  useEffect(() => {
    if (taskId === undefined) return
    if (detailReady) return
    void loadTask(taskId)
  }, [taskId, detailReady, loadTask])

  // 待办表单一旦切走就无法保存；只在「待办 → 运行中/已关闭」这个方向提示一次。
  useEffect(() => {
    if (!task) return
    const lifecycle = taskLifecycle(task)
    const previous = previousLifecycleRef.current
    previousLifecycleRef.current = { taskId: task.id, lifecycle }
    if (!previous || previous.taskId !== task.id) {
      localPermanentCloseRef.current = false
      return
    }
    if (previous.lifecycle === lifecycle) return
    if (localPermanentCloseRef.current) {
      localPermanentCloseRef.current = false
      return
    }
    if (previous.lifecycle === 'pending') toast('任务状态已更新，编辑表单已关闭')
  }, [task])

  useEffect(() => {
    if (taskId === undefined) return
    if (useSessionStore.getState().loadedTaskIds[taskId]) return
    void fetchSessions(taskId)
  }, [taskId, fetchSessions])

  const needsSessions = !!task && task.status === 'open' && !isTaskRunning(task)
  const hasSessions = sessionsLoaded && sessionCount > 0
  const repoLoading = needsSessions && !sessionsLoaded && !sessionsError
  const repoEditable = !!task && needsSessions && sessionsLoaded && !sessionsError && !hasSessions
  const repoLockReason = useMemo(() => {
    if (!task || repoEditable) return undefined
    if (needsSessions && !sessionsLoaded && sessionsError)
      return '对话状态加载失败，代码库暂不可更换'
    return taskRepoLockReason(task, hasSessions) ?? undefined
  }, [task, repoEditable, needsSessions, sessionsLoaded, sessionsError, hasSessions])

  const repoName = useRepoStore((state) =>
    task && task.repoId !== null ? state.getRepo(task.repoId)?.name : null,
  )
  const activity = eventsForTask ? countTaskActivity(eventsForTask) : null

  if (taskId === undefined) {
    return (
      <PageLayout>
        <PageHeader title="任务详情" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="text-muted-foreground text-sm">任务不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/home')}>
            返回首页
          </Button>
        </div>
      </PageLayout>
    )
  }

  if (task === undefined || task.description === undefined) {
    return (
      <PageLayout>
        <PageHeader title="任务详情" backButton />
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground text-sm">
          <Loader2 size={16} className="animate-spin" />
          加载中…
        </div>
      </PageLayout>
    )
  }

  const lifecycle = taskLifecycle(task)
  return (
    <PageLayout>
      <PageHeader title="任务详情" backButton />
      <TaskDetailSettings
        key={`${task.id}:${lifecycle}`}
        task={task}
        repoName={repoName}
        repos={repos}
        teams={teams}
        agents={agents}
        repoEditable={repoEditable}
        repoLoading={repoLoading}
        reposLoading={reposLoading}
        {...(repoLockReason ? { repoLockReason } : {})}
        activity={activity}
        onPermanentCloseChange={(active) => {
          localPermanentCloseRef.current = active
        }}
      />
    </PageLayout>
  )
}

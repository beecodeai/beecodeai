/**
 * TaskFormPage — 任务创建 / 任务详情
 *
 * /home/tasks/create 渲染创建表单（TaskForm）；
 * /home/tasks/:id/edit 渲染任务详情（TaskDetailSettings，按态自适应）。
 */
import { Loader2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskDetailSettings } from '@/components/tasks/task-detail-settings.js'
import { TaskForm } from '@/components/tasks/task-form.js'
import { Button } from '@/components/ui/index.js'
import { type RepoSortable, sortReposByPinned } from '@/lib/repo-source.js'
import { errorText } from '@/lib/sdk'
import { countTaskActivity, isTaskRunning, taskRepoLockReason } from '@/lib/task-state.js'
import { useAgentStore } from '@/services/agent-store.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import { isVirtualCollectionId, useCollectionStore } from '@/services/collection-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { parseTaskIdParam } from '@/utils/task-id'

/** 候选库不超过这个数时直接平铺，超过才用「选择代码库」弹层。 */
export const MAX_TILED_REPOS = 4

/** 平铺的代码库统一置顶优先：清单已收窄出候选时对候选排序；收窄为空且候选不多时平铺全部候选库。 */
export function resolveTiledRepos<T extends RepoSortable>(narrowed: T[], all: T[]): T[] {
  if (narrowed.length > 0) return sortReposByPinned(narrowed)
  if (all.length === 0 || all.length > MAX_TILED_REPOS) return narrowed
  return sortReposByPinned(all)
}

interface TaskFormData {
  title: string
  description?: string
  repoId: number
  credentialIds?: number[]
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: number[]
}

export function TaskFormPage() {
  const { id: idParam } = useParams<{ id: string }>()
  const taskId = parseTaskIdParam(idParam)
  const isEdit = taskId !== undefined
  const navigate = useNavigate()

  const { repos, fetchRepos } = useRepoStore()
  const { agents, fetchAgents } = useAgentStore()
  const addTask = useTaskStore((state) => state.addTask)
  const loadTask = useTaskStore((state) => state.loadTask)
  const task = useTaskStore((state) =>
    isEdit && taskId !== undefined ? state.taskById[taskId] : undefined,
  )
  const eventsForTask = useTaskStore((state) =>
    taskId !== undefined ? state.eventLogs[taskId] : undefined,
  )

  const fetchSessions = useSessionStore((state) => state.fetchSessions)
  const sessionsLoaded = useSessionStore((state) =>
    isEdit && taskId !== undefined ? state.loadedTaskIds[taskId] === true : false,
  )
  const sessionsError = useSessionStore((state) =>
    isEdit && taskId !== undefined ? state.taskErrors[taskId] : undefined,
  )
  const sessionCount = useSessionStore((state) =>
    isEdit && taskId !== undefined ? (state.sessionIdsByTask[taskId]?.length ?? 0) : 0,
  )

  const activeCollectionId = useCollectionStore((state) => state.activeCollectionId)
  const collections = useCollectionStore((state) => state.collections)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailLoaded, setDetailLoaded] = useState(false)

  useEffect(() => {
    fetchRepos()
    fetchAgents()
  }, [fetchRepos, fetchAgents])

  // 任务详情需要 description 与完整事件（评论 / 事件计数）；两者就绪前不显示假数据。
  const detailReady = task?.description !== undefined && eventsForTask !== undefined

  useEffect(() => {
    if (!isEdit || taskId === undefined) return
    if (detailReady) {
      setDetailLoaded(true)
      return
    }
    let cancelled = false
    setDetailLoaded(false)
    void loadTask(taskId).finally(() => {
      if (!cancelled) setDetailLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [isEdit, taskId, detailReady, loadTask])

  // 换库判定需要「是否从未有过会话」：编辑页单独拉一次会话列表，加载完成前不放开代码库。
  useEffect(() => {
    if (!isEdit || taskId === undefined) return
    if (useSessionStore.getState().loadedTaskIds[taskId]) return
    void fetchSessions(taskId)
  }, [isEdit, taskId, fetchSessions])

  const activeCollection = useMemo(
    () => collections.find((collection) => collection.id === activeCollectionId),
    [collections, activeCollectionId],
  )

  // 代码库：只有「从未开始」（开放、无 Agent、从未有过会话）可改；加载完成前不放开。
  const needsSessions = isEdit && !!task && task.status === 'open' && !isTaskRunning(task)
  const hasSessions = sessionsLoaded && sessionCount > 0
  const repoLoading = isEdit && needsSessions && !sessionsLoaded && !sessionsError
  const repoEditable = !isEdit
    ? true
    : !!task && needsSessions && sessionsLoaded && !sessionsError && !hasSessions
  const repoLockReason = useMemo(() => {
    if (!isEdit || !task || repoEditable) return undefined
    if (needsSessions && !sessionsLoaded && sessionsError)
      return '对话状态加载失败，代码库暂不可更换'
    return taskRepoLockReason(task, hasSessions) ?? undefined
  }, [isEdit, task, repoEditable, needsSessions, sessionsLoaded, sessionsError, hasSessions])

  // 创建：按当前清单类型收窄可选库。
  const availableRepos = useMemo(() => {
    const narrowed = isVirtualCollectionId(activeCollectionId)
      ? repos.filter((repo) => repo.pinnedAt != null)
      : !activeCollection || activeCollection.repoIds.length === 0
        ? []
        : repos.filter((repo) => activeCollection.repoIds.includes(repo.id))
    // 平铺的库统一置顶优先；清单没收窄出候选库时，候选总数少就直接平铺
    return resolveTiledRepos(narrowed, repos)
  }, [repos, activeCollectionId, activeCollection])

  const repoName = useRepoStore((state) => (task ? state.getRepo(task.repoId)?.name : null))
  const activity = eventsForTask ? countTaskActivity(eventsForTask) : null

  const handleCreate = async (data: TaskFormData) => {
    if (submitting) return
    setSubmitting(true)
    try {
      const created = await addTask({
        repoId: data.repoId,
        title: data.title,
        description: data.description,
        credentialIds: data.credentialIds,
        isRecurring: data.isRecurring,
        recurrenceRule: data.recurrenceRule,
        dtstart: data.dtstart,
        recurringAgentIds: data.recurringAgentIds,
      })
      navigate(`/home/tasks/${created.id}`, { replace: true })
    } catch (e) {
      console.error('[TaskFormPage] create failed:', e)
      const message = isOutcomeUnknown(e)
        ? '创建结果未知；已刷新中心任务列表，未自动重试，请先返回任务列表确认'
        : errorText(e)
      setError(message)
    } finally {
      setSubmitting(false)
    }
  }

  if (isEdit) {
    if (!detailLoaded && (task === undefined || task.description === undefined)) {
      return (
        <PageLayout>
          <PageHeader title="任务详情" backButton />
          <div className="flex-1 flex items-center justify-center gap-2 text-muted-foreground text-sm">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        </PageLayout>
      )
    }
    if (task === undefined) {
      return (
        <PageLayout>
          <PageHeader title="任务详情" backButton />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">任务不存在</p>
            <Button variant="ghost" size="sm" onClick={() => navigate('/home')}>
              返回首页
            </Button>
          </div>
        </PageLayout>
      )
    }
    if (task.description === undefined) {
      return (
        <PageLayout>
          <PageHeader title="任务详情" backButton />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">任务详情加载失败，无法安全编辑</p>
            <Button variant="outline" size="sm" onClick={() => void loadTask(task.id)}>
              重试
            </Button>
          </div>
        </PageLayout>
      )
    }
    return (
      <PageLayout>
        <PageHeader title="任务详情" backButton />
        <TaskDetailSettings
          key={`${task.id}:${task.status}:${task.workflowStage}`}
          task={task}
          repoName={repoName}
          repos={repos}
          agents={agents}
          repoEditable={repoEditable}
          repoLoading={repoLoading}
          {...(repoLockReason ? { repoLockReason } : {})}
          activity={activity}
        />
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader title="创建任务" backButton />
      {error && (
        <div className="mx-4 mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-md">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-xs text-destructive/70 hover:text-destructive mt-1"
          >
            关闭
          </button>
        </div>
      )}
      <TaskForm
        availableRepos={availableRepos}
        allRepos={repos}
        agents={agents}
        onSubmit={handleCreate}
        submitting={submitting}
      />
    </PageLayout>
  )
}

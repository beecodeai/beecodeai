/**
 * TaskFormPage — 任务创建 / 任务详情
 *
 * /home/tasks/create 渲染创建表单（TaskForm）；
 * /home/tasks/:id/edit 渲染任务详情（TaskDetailSettings，按态自适应）。
 */
import { Loader2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskDetailSettings } from '@/components/tasks/task-detail-settings.js'
import { TaskForm, type TaskFormHandle } from '@/components/tasks/task-form.js'
import { Button } from '@/components/ui/index.js'
import { errorText } from '@/lib/sdk'
import {
  countTaskActivity,
  isTaskRunning,
  type TaskLifecycle,
  taskLifecycle,
  taskRepoLockReason,
} from '@/lib/task-state.js'
import { getAccountScope } from '@/services/account-scope.js'
import { useAgentStore } from '@/services/agent-store.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import {
  clearCreateTaskDraft,
  getCreateTaskDraftStore,
} from '@/services/create-task-draft-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useTeamStore } from '@/services/team-store.js'
import { parseTaskIdParam } from '@/utils/task-id'

interface TaskFormData {
  teamId: number
  repoId: number
  title: string
  description?: string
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
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id ?? null
  // 草稿按「Server + 账号」分键；store 创建时同步从 localStorage 恢复
  const draftScope = isEdit || currentUserId === null ? null : getAccountScope(currentUserId)
  const draftStore = useMemo(
    () => (draftScope ? getCreateTaskDraftStore(draftScope) : null),
    [draftScope],
  )
  const formRef = useRef<TaskFormHandle>(null)
  const previousLifecycleRef = useRef<{ taskId: number; lifecycle: TaskLifecycle } | null>(null)
  const localPermanentCloseRef = useRef(false)

  const { repos, fetchRepos, loading: reposLoading, loaded: reposLoaded } = useRepoStore()
  const { teams, fetchTeams, loaded: teamsLoaded, activeTeamId } = useTeamStore()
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

  // 只在首页当前团队仍是真实团队时预选；虚拟团队（全部/我的）交给表单默认排序第一项。
  const defaultTeamId = teams.find((team) => team.id === activeTeamId)?.id

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailLoaded, setDetailLoaded] = useState(false)

  useEffect(() => {
    fetchRepos()
    fetchAgents()
    fetchTeams()
  }, [fetchRepos, fetchAgents, fetchTeams])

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

  // 待办表单一旦切走就无法保存；只在这一个方向提示，避免阶段变化和本地「移至待办」也弹提示。
  // detailLoaded 之前页面还没展示表单，不提示，避免打开页面时刚好被关闭也弹一句。
  useEffect(() => {
    if (!task || !detailLoaded) return
    const lifecycle = taskLifecycle(task)
    const previous = previousLifecycleRef.current
    previousLifecycleRef.current = { taskId: task.id, lifecycle }
    // 换任务或生命周期没变：不消费本地关闭标记，避免关闭途中一次普通刷新把标记吞掉。
    if (!previous || previous.taskId !== task.id) {
      localPermanentCloseRef.current = false
      return
    }
    if (previous.lifecycle === lifecycle) return
    // 本页「永久关闭」已经有「已永久关闭」成功提示，不再叠一条通用提示。
    const localPermanentClose = localPermanentCloseRef.current
    localPermanentCloseRef.current = false
    if (localPermanentClose) return
    if (previous.lifecycle === 'pending') {
      toast('任务状态已更新，编辑表单已关闭')
    }
  }, [task, detailLoaded])

  // 换库判定需要「是否从未有过会话」：编辑页单独拉一次会话列表，加载完成前不放开代码库。
  useEffect(() => {
    if (!isEdit || taskId === undefined) return
    if (useSessionStore.getState().loadedTaskIds[taskId]) return
    void fetchSessions(taskId)
  }, [isEdit, taskId, fetchSessions])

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

  const repoName = useRepoStore((state) =>
    task && task.repoId !== null ? state.getRepo(task.repoId)?.name : null,
  )
  const activity = eventsForTask ? countTaskActivity(eventsForTask) : null

  const handleCreate = async (data: TaskFormData) => {
    if (submitting) return
    setSubmitting(true)
    try {
      const created = await addTask({
        teamId: data.teamId,
        repoId: data.repoId,
        title: data.title,
        description: data.description,
        credentialIds: data.credentialIds,
        isRecurring: data.isRecurring,
        recurrenceRule: data.recurrenceRule,
        dtstart: data.dtstart,
        recurringAgentIds: data.recurringAgentIds,
      })
      // 草稿先清再跳：不能等卸载后再删，否则可能被在途写入复活
      if (draftStore) clearCreateTaskDraft(draftStore)
      const go = () => navigate(`/home/tasks/${created.id}`, { replace: true })
      // 先撤掉守卫压入的同 URL 哨兵项，replace 才会替换创建页本身；否则返回会回到创建页
      if (formRef.current) formRef.current.leaveAfterSave(go)
      else go()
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
    // 生命周期变化才重建表单；流程阶段变化不能丢草稿。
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

  return (
    <PageLayout>
      <PageHeader
        title="创建任务"
        backButton
        beforeBack={async () => {
          // 表单还没渲染（加载中/无团队）时不要拦住返回
          if (!formRef.current) return true
          formRef.current.requestLeave()
          return false
        }}
      />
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
      {teams.length === 0 && teamsLoaded ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="text-sm text-muted-foreground">还没有团队，先创建团队再建任务</p>
          <Button variant="primary" size="sm" onClick={() => navigate('/teams/create')}>
            先创建团队
          </Button>
        </div>
      ) : !teamsLoaded || !reposLoaded ? (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          加载中…
        </div>
      ) : (
        <TaskForm
          ref={formRef}
          repos={repos}
          teams={teams}
          defaultTeamId={defaultTeamId}
          agents={agents}
          onSubmit={handleCreate}
          submitting={submitting}
          initialDraft={draftStore?.getState()}
          onLeave={() => navigate(-1)}
          onCreateCredential={() => navigate('/credentials/create')}
          {...(draftStore ? { draftStore } : {})}
        />
      )}
    </PageLayout>
  )
}

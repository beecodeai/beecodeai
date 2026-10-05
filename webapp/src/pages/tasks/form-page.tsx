/**
 * TaskFormPage — 任务创建/编辑共用页面
 *
 * /home/tasks/create 与 /home/tasks/:id/edit 渲染同一组件：
 * 无 id = 创建（创建后落到任务详情）；有 id = 编辑（保存后留在本页）。
 */
import { Loader2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskForm } from '@/components/tasks/task-form.js'
import { Button } from '@/components/ui/index.js'
import { type RepoSortable, sortReposByPinned } from '@/lib/repo-source.js'
import { errorText } from '@/lib/sdk'
import { isTaskRunning, taskDescriptionLockReason, taskRepoLockReason } from '@/lib/task-state.js'
import { useAgentStore } from '@/services/agent-store.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import { isVirtualCollectionId, useCollectionStore } from '@/services/collection-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { parseTaskIdParam } from '@/utils/task-id'

/** 候选库不超过这个数时直接平铺，超过才用「选择代码库」弹层。 */
export const MAX_TILED_REPOS = 4

/** 清单收窄为空且候选总数不多时，直接平铺全部候选库（按置顶排序）。 */
export function resolveTiledRepos<T extends RepoSortable>(narrowed: T[], all: T[]): T[] {
  if (narrowed.length > 0) return narrowed
  if (all.length === 0 || all.length > MAX_TILED_REPOS) return narrowed
  return sortReposByPinned(all)
}

interface TaskFormData {
  title: string
  description?: string
  repoId: number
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
  const { taskById, refreshTaskMetadata, addTask, updateTask, closeTask } = useTaskStore()
  const fetchSessions = useSessionStore((s) => s.fetchSessions)
  const sessionsLoaded = useSessionStore((s) =>
    isEdit && taskId ? s.loadedTaskIds[taskId] === true : false,
  )
  const sessionsError = useSessionStore((s) =>
    isEdit && taskId ? s.taskErrors[taskId] : undefined,
  )
  const sessionCount = useSessionStore((s) =>
    isEdit && taskId ? (s.sessionIdsByTask[taskId]?.length ?? 0) : 0,
  )
  const activeCollectionId = useCollectionStore((s) => s.activeCollectionId)
  const collections = useCollectionStore((s) => s.collections)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // task/list 不返回 description：必须等 task/get 详情回来再初始化表单
  const [detailLoaded, setDetailLoaded] = useState(false)

  const task = useMemo(
    () => (isEdit ? taskById[taskId ?? ''] : undefined),
    [isEdit, taskById, taskId],
  )

  useEffect(() => {
    fetchRepos()
    fetchAgents()
  }, [fetchRepos, fetchAgents])

  useEffect(() => {
    if (!isEdit) return
    if (!taskId) {
      setDetailLoaded(false)
      return
    }
    if (taskById[taskId]?.description !== undefined) {
      setDetailLoaded(true)
      return
    }
    let cancelled = false
    setDetailLoaded(false)
    void refreshTaskMetadata(taskId).finally(() => {
      if (!cancelled) setDetailLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [isEdit, taskId, taskById, refreshTaskMetadata])

  // 换库判定需要「是否从未有过会话」：编辑页单独拉一次会话列表，加载完成前不放开代码库。
  useEffect(() => {
    if (!isEdit || !taskId) return
    if (useSessionStore.getState().loadedTaskIds[taskId]) return
    void fetchSessions(taskId)
  }, [isEdit, taskId, fetchSessions])

  const activeCollection = useMemo(
    () => collections.find((c) => c.id === activeCollectionId),
    [collections, activeCollectionId],
  )

  // 描述锁定原因：进行中/已关闭都锁定，仅供编辑页禁用展示；服务端仍是唯一强制点。
  const descriptionLockReason =
    isEdit && task ? (taskDescriptionLockReason(task) ?? undefined) : undefined

  // 代码库：只有「从未开始」（开放、无 Agent、从未有过会话）可改；加载完成前不放开。
  const needsSessions = isEdit && !!task && task.status === 'open' && !isTaskRunning(task)
  const hasSessions = sessionsLoaded && sessionCount > 0
  const repoLoading = needsSessions && !sessionsLoaded && !sessionsError
  const repoEditable = !isEdit
    ? true
    : !!task && needsSessions && sessionsLoaded && !sessionsError && !hasSessions
  const repoLockReason = useMemo(() => {
    if (!isEdit || !task || repoEditable) return undefined
    if (needsSessions && !sessionsLoaded && sessionsError)
      return '对话状态加载失败，代码库暂不可更换'
    return taskRepoLockReason(task, hasSessions) ?? undefined
  }, [isEdit, task, repoEditable, needsSessions, sessionsLoaded, sessionsError, hasSessions])

  // 创建：按当前清单类型收窄可选库；编辑：只含当前任务的库
  const availableRepos = useMemo(() => {
    if (isEdit) {
      if (!task) return []
      // 可换库时按候选总数决定平铺（与创建页一致）；只读时仅保留当前库用于展示。
      if (repoEditable) return resolveTiledRepos([], repos)
      const repo = repos.find((r) => r.id === task.repoId)
      return repo ? [repo] : []
    }
    const narrowed = isVirtualCollectionId(activeCollectionId)
      ? sortReposByPinned(repos.filter((repo) => repo.pinnedAt != null))
      : !activeCollection || activeCollection.repoIds.length === 0
        ? []
        : repos.filter((repo) => activeCollection.repoIds.includes(repo.id))
    // 清单没收窄出候选库时，候选总数少就直接平铺，避免为一个库还开一次弹层
    return resolveTiledRepos(narrowed, repos)
  }, [isEdit, task, repos, repoEditable, activeCollectionId, activeCollection])

  async function handlePermanentClose() {
    if (!taskId) return
    try {
      await closeTask(taskId, true)
      navigate(-1)
    } catch (e) {
      console.error('[TaskFormPage] permanent close failed:', e)
      toast.error(errorText(e))
    }
  }

  const handleSubmit = async (data: TaskFormData) => {
    if (submitting) return
    setSubmitting(true)
    try {
      if (isEdit && taskId) {
        await updateTask(taskId, {
          title: data.title,
          description: data.description,
          isRecurring: data.isRecurring,
          recurrenceRule: data.recurrenceRule,
          dtstart: data.dtstart,
          recurringAgentIds: data.recurringAgentIds,
          // 仅当代码库确实变化才带 repoId；同库编辑不碰。
          ...(task && data.repoId !== task.repoId ? { repoId: data.repoId } : {}),
        })
        // 保存后留在编辑页
        toast.success('保存成功')
      } else {
        const task = await addTask({
          repoId: data.repoId,
          title: data.title,
          description: data.description,
          isRecurring: data.isRecurring,
          recurrenceRule: data.recurrenceRule,
          dtstart: data.dtstart,
          recurringAgentIds: data.recurringAgentIds,
        })
        navigate(`/home/tasks/${task.id}`, { replace: true })
      }
    } catch (e) {
      console.error('[TaskFormPage] submit failed:', e)
      const message = isOutcomeUnknown(e)
        ? '创建结果未知；已刷新中心任务列表，未自动重试，请先返回任务列表确认'
        : errorText(e)
      if (isEdit) toast.error(message)
      else setError(message)
    } finally {
      setSubmitting(false)
    }
  }

  if (isEdit) {
    if (!task) {
      return (
        <PageLayout>
          <PageHeader title="编辑任务" backButton />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">任务不存在</p>
            <Button variant="ghost" size="sm" onClick={() => navigate('/home')}>
              返回首页
            </Button>
          </div>
        </PageLayout>
      )
    }
    if (task.description === undefined && !detailLoaded) {
      return (
        <PageLayout>
          <PageHeader title="编辑任务" backButton />
          <div className="flex-1 flex items-center justify-center gap-2 text-muted-foreground text-sm">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        </PageLayout>
      )
    }
    if (task.description === undefined) {
      return (
        <PageLayout>
          <PageHeader title="编辑任务" backButton />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">任务详情加载失败，无法安全编辑</p>
            <Button variant="outline" size="sm" onClick={() => void refreshTaskMetadata(task.id)}>
              重试
            </Button>
          </div>
        </PageLayout>
      )
    }
  }

  return (
    <PageLayout>
      <PageHeader title={isEdit ? '编辑任务' : '创建任务'} backButton />
      {!isEdit && error && (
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
        {...(isEdit && task
          ? {
              taskId: task.id,
              initialData: {
                title: task.title,
                description: task.description || undefined,
                repoId: task.repoId,
                isRecurring: task.isRecurring,
                recurrenceRule: task.recurrenceRule,
                dtstart: task.dtstart,
                recurringAgentIds: task.recurringAgentIds,
                agentIds: task.agentIds,
                pausedAgentIds: task.pausedAgentIds,
              },
            }
          : {})}
        availableRepos={availableRepos}
        allRepos={repos}
        agents={agents}
        onSubmit={handleSubmit}
        onPermanentClose={isEdit && task?.isRecurring ? handlePermanentClose : undefined}
        isEdit={isEdit}
        submitting={submitting}
        descriptionLockReason={descriptionLockReason}
        repoEditable={repoEditable}
        repoLockReason={repoLockReason}
        repoLoading={repoLoading}
      />
    </PageLayout>
  )
}

/**
 * TaskEdit — Task 编辑页面
 *
 * 全屏表单页面，用于编辑 Task。
 * 支持修改标题和重复任务配置（重复 ↔ 普通转换）。
 * 编辑成功后返回 Task 详情页。
 */

import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskForm } from '@/components/tasks/task-form.js'
import { Button } from '@/components/ui/index.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { parseTaskIdParam } from '@/utils/task-id'

export function TaskEdit() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parseTaskIdParam(idParam)
  const navigate = useNavigate()
  const { taskById, refreshTaskMetadata, updateTask, closeTask } = useTaskStore()
  const { repos, fetchRepos } = useRepoStore()
  const { agents, fetchAgents } = useAgentStore()
  const [submitting, setSubmitting] = useState(false)

  const task = useMemo(() => taskById[id ?? ''], [taskById, id])

  // 编辑模式：可选项目只含当前任务的 repo
  const editRepos = useMemo(() => {
    if (!task) return []
    const repo = repos.find((r) => r.id === task.repoId)
    return repo ? [repo] : []
  }, [repos, task])

  // 初始加载
  useEffect(() => {
    if (id) void refreshTaskMetadata(id)
    fetchRepos()
    fetchAgents()
  }, [id, refreshTaskMetadata, fetchRepos, fetchAgents])

  /** 永久关闭重复任务 */
  const handlePermanentClose = async () => {
    if (!id) return
    try {
      await closeTask(id, true)
      navigate(-1)
    } catch (e) {
      console.error('[TaskEdit] permanent close failed:', e)
      toast.error(e instanceof Error ? e.message : '永久关闭失败')
    }
  }

  // 404 处理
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

  const handleSubmit = async (data: {
    title: string
    description?: string
    repoId: number
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
  }) => {
    if (!id) return
    setSubmitting(true)
    try {
      await updateTask(id, {
        title: data.title,
        description: data.description,
        isRecurring: data.isRecurring,
        recurrenceRule: data.recurrenceRule,
        dtstart: data.dtstart,
        recurringAgentIds: data.recurringAgentIds,
      })
      navigate(-1)
    } catch (e) {
      console.error('[TaskEdit] submit failed:', e)
      toast.error(e instanceof Error ? e.message : '保存失败，请重试')
      setSubmitting(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="编辑任务" backButton />
      <TaskForm
        taskId={task.id}
        initialData={{
          title: task.title,
          description: task.description || undefined,
          repoId: task.repoId,
          isRecurring: task.isRecurring,
          recurrenceRule: task.recurrenceRule,
          dtstart: task.dtstart,
          recurringAgentIds: task.recurringAgentIds,
          agentIds: task.agentIds,
          pausedAgentIds: task.pausedAgentIds,
        }}
        availableRepos={editRepos}
        agents={agents}
        onSubmit={handleSubmit}
        onPermanentClose={task.isRecurring ? handlePermanentClose : undefined}
        isEdit
        submitting={submitting}
      />
    </PageLayout>
  )
}

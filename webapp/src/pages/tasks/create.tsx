/**
 * TaskCreate — Task 创建页面
 *
 * 全屏表单页面，用于创建新 Task。
 * 创建成功后跳转到 Task 详情页。
 */

import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header.js'
import { PageLayout } from '@/components/page-layout.js'
import { TaskForm } from '@/components/tasks/task-form.js'
import { sortReposByPinned } from '@/lib/repo-source.js'
import { useAgentStore } from '@/services/agent-store.js'
import { isOutcomeUnknown } from '@/services/central-mutation.js'
import { isVirtualCollectionId, useCollectionStore } from '@/services/collection-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTaskStore } from '@/services/task-store.js'

export function TaskCreate() {
  const navigate = useNavigate()
  const { repos, fetchRepos } = useRepoStore()
  const { addTask } = useTaskStore()
  const { agents, fetchAgents } = useAgentStore()
  const activeCollectionId = useCollectionStore((s) => s.activeCollectionId)
  const collections = useCollectionStore((s) => s.collections)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 初始加载
  useEffect(() => {
    fetchRepos()
    fetchAgents()
  }, [fetchRepos, fetchAgents])

  const activeCollection = useMemo(
    () => collections.find((c) => c.id === activeCollectionId),
    [collections, activeCollectionId],
  )

  // 平铺胶囊按当前清单类型收窄：自定义清单 = 清单的库；特殊清单 = 我的置顶库
  const availableRepos = useMemo(() => {
    if (isVirtualCollectionId(activeCollectionId))
      return sortReposByPinned(repos.filter((repo) => repo.pinnedAt != null))
    // 清单为空（含自定义清单未选库）：不给全量胶囊，改用正常「选择代码库」按钮
    if (!activeCollection || activeCollection.repoIds.length === 0) return []
    return repos.filter((repo) => activeCollection.repoIds.includes(repo.id))
  }, [repos, activeCollectionId, activeCollection])

  const handleSubmit = async (data: {
    title: string
    description?: string
    repoId: number
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
  }) => {
    if (submitting) return
    setSubmitting(true)

    try {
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
    } catch (e) {
      console.error('[TaskCreate] create failed:', e)
      setError(
        isOutcomeUnknown(e)
          ? '创建结果未知；已刷新中心任务列表，未自动重试，请先返回任务列表确认'
          : e instanceof Error
            ? e.message
            : '创建失败，请重试',
      )
    } finally {
      setSubmitting(false)
    }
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
        onSubmit={handleSubmit}
        submitting={submitting}
      />
    </PageLayout>
  )
}

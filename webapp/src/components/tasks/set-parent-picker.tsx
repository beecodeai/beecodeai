/**
 * SetParentPicker — 父任务选择器（Human 干预）
 *
 * 只列本任务的关联任务（relatedIds），无搜索；第一行「无」= 解除。
 * 当前父任务打勾；已关闭的关联任务置灰不可选。
 * 打开时懒加载未缓存的关联任务；加载失败给错误与重试。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import { WORKFLOW_STAGE_LABELS } from '@/lib/task-workflow.js'
import { useAgentStore } from '@/services/agent-store'
import { useTaskStore } from '@/services/task-store'

/** PickerModal 的单选 id 不能为 null；0 不是合法任务 id，用来表示「无父任务」。 */
const NO_PARENT_ID = 0

interface SetParentPickerProps {
  open: boolean
  onClose: () => void
  task: TaskConfig
}

export function SetParentPicker({ open, onClose, task }: SetParentPickerProps) {
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskMetadata = useTaskStore((state) => state.refreshTaskMetadata)
  const setParent = useTaskStore((state) => state.setParent)
  const agents = useAgentStore((state) => state.agents)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const hydratedRef = useRef(false)

  const candidateIds = useMemo(
    () => task.relatedIds.filter((id) => id !== task.id),
    [task.relatedIds, task.id],
  )

  const hydrate = useCallback(async () => {
    const currentById = useTaskStore.getState().taskById
    const missing = task.relatedIds.filter((id) => id !== task.id && !currentById[id])
    if (missing.length === 0) return
    setLoading(true)
    setLoadError(null)
    try {
      await Promise.all(
        missing.map((id) =>
          refreshTaskMetadata(id, { throwOnError: true, updateListIndex: false }),
        ),
      )
    } catch (error) {
      setLoadError(errorText(error))
    } finally {
      setLoading(false)
    }
  }, [task.id, task.relatedIds, refreshTaskMetadata])

  useEffect(() => {
    if (!open) {
      hydratedRef.current = false
      return
    }
    if (hydratedRef.current) return
    hydratedRef.current = true
    void hydrate()
  }, [open, hydrate])

  const apply = async (parentTaskId: number | null) => {
    if (submitting) return
    if (parentTaskId === task.parentTaskId) {
      onClose()
      return
    }
    setSubmitting(true)
    try {
      await setParent(task.id, parentTaskId)
      onClose()
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSubmitting(false)
    }
  }

  const items = useMemo<PickerItem[]>(() => {
    if (loadError) return []
    const rows: PickerItem[] = [
      { id: NO_PARENT_ID, label: '无', subtitle: '不使用父任务（解除关系）' },
    ]
    for (const id of candidateIds) {
      const candidate = taskById[id]
      if (!candidate) continue
      const executor =
        agents.find((agent) => agent.id === candidate.executorAgentId)?.name ?? '未分配'
      rows.push({
        id,
        label: candidate.title,
        subtitle: `#${candidate.id} · ${WORKFLOW_STAGE_LABELS[candidate.workflowStage]} · ${executor}`,
        disabled: candidate.status === 'closed',
        disabledDescription: '已关闭',
      })
    }
    return rows
  }, [loadError, candidateIds, taskById, agents])

  const emptyGuide =
    !loading && !loadError && candidateIds.length === 0 ? (
      <p className="pb-2 text-center text-[12px] leading-5 text-muted-foreground">
        还没有关联任务。在评论里引用一个任务，或用 task link 关联后再来设置父任务
      </p>
    ) : undefined

  return (
    <PickerModal
      visible={open}
      title={task.parentTaskId === null ? '设置父任务' : '更改父任务'}
      items={items}
      selectedId={task.parentTaskId ?? NO_PARENT_ID}
      loading={loading}
      closeOnSelect={false}
      header={emptyGuide}
      emptyText={loadError ?? '只能从本任务的关联任务中选择'}
      {...(loadError ? { emptyAction: { label: '重试', onClick: () => void hydrate() } } : {})}
      onSelect={(item) => {
        if (item.disabled) return
        void apply(item.id === NO_PARENT_ID ? null : Number(item.id))
      }}
      onClose={onClose}
    />
  )
}

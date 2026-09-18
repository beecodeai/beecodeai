/**
 * SetParentDialog — 父任务选择器（Human 干预）
 *
 * 只列本任务的关联任务（relatedIds），无搜索；第一行「无」= 解除。
 * 当前父任务高亮打勾；已关闭的关联任务置灰不可选。
 */
import { Check, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { WORKFLOW_STAGE_LABELS } from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { useTaskStore } from '@/services/task-store'

interface SetParentDialogProps {
  open: boolean
  onClose: () => void
  task: TaskConfig
}

export function SetParentDialog({ open, onClose, task }: SetParentDialogProps) {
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
      await Promise.all(missing.map((id) => refreshTaskMetadata(id, { throwOnError: true })))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载关联任务失败')
    } finally {
      setLoading(false)
    }
  }, [task.id, task.parentTaskId, task.relatedIds, refreshTaskMetadata])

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
      toast.success(parentTaskId === null ? '已解除父任务' : '父任务已更新')
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '设置父任务失败')
    } finally {
      setSubmitting(false)
    }
  }

  const executorName = (candidate: TaskConfig) =>
    agents.find((agent) => agent.id === candidate.executorAgentId)?.name ?? '未分配'

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && !submitting && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{task.parentTaskId === null ? '设置父任务' : '更改父任务'}</DialogTitle>
          <DialogDescription>只能从本任务的关联任务中选择</DialogDescription>
        </DialogHeader>

        <div className="py-3">
          {loading ? (
            <div className="flex items-center justify-center py-6">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : loadError !== null ? (
            <div className="flex flex-col items-center gap-3 py-6">
              <p className="text-center text-sm text-destructive">{loadError}</p>
              <button
                type="button"
                onClick={() => void hydrate()}
                className="rounded-md px-3 py-1.5 text-sm font-medium text-primary active:bg-slate-100"
              >
                重试
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-100">
              <ParentRow
                selected={task.parentTaskId === null}
                disabled={submitting}
                title="无"
                subtitle="不使用父任务（解除关系）"
                onSelect={() => void apply(null)}
              />
              {candidateIds.map((id) => {
                const candidate = taskById[id]
                if (!candidate) return null
                return (
                  <ParentRow
                    key={id}
                    selected={candidate.id === task.parentTaskId}
                    disabled={submitting || candidate.status === 'closed'}
                    title={candidate.title}
                    subtitle={
                      '#' +
                      candidate.id +
                      ' · ' +
                      WORKFLOW_STAGE_LABELS[candidate.workflowStage] +
                      ' · ' +
                      executorName(candidate)
                    }
                    onSelect={() => void apply(candidate.id)}
                  />
                )
              })}
            </div>
          )}
          {!loading && loadError === null && candidateIds.length === 0 && (
            <p className="px-1 pt-3 text-center text-[12px] text-slate-400">
              还没有关联任务。在评论里引用一个任务，或用 task link 关联后再来设置父任务
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ParentRow(props: {
  selected: boolean
  disabled: boolean
  title: string
  subtitle: string
  onSelect: () => void
}) {
  const { selected, disabled, title, subtitle, onSelect } = props
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-3 px-3 py-3 text-left transition-colors',
        disabled ? 'cursor-not-allowed opacity-40' : 'hover:bg-slate-50 active:bg-slate-100',
        selected && 'bg-primary/5',
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[15px] text-slate-900">{title}</span>
        <span className="mt-0.5 block truncate text-[12px] text-slate-400">{subtitle}</span>
      </span>
      {selected && <Check size={16} className="shrink-0 text-primary" />}
    </button>
  )
}

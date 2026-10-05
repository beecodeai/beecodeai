import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { FormCard } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { TaskCredentialSummary } from '@/lib/sdk/modules/task.js'
import { getClient } from '@/services/agent-client'
import { useTaskStore } from '@/services/task-store'
import { useCredentialCandidates } from './use-credential-candidates.js'

interface TaskCredentialCardProps {
  taskId: number
  repoId: number
  credentialIds: number[]
  isRecurring: boolean
  isPending: boolean
  /** 任务开放（待办 / 进行中）时可移除；已关闭只读。 */
  canEdit: boolean
}

function sourceTag(item: TaskCredentialSummary): string {
  if (item.source === 'auto') return '库级自动授权'
  if (item.source === 'personal') return '个人'
  if (item.source === 'task') return '任务临时'
  return item.ownerRepoName ?? '库'
}

/**
 * 任务详情「任务凭证」：展示 tasks.credentialIds 的生效/失效凭证，并支持移除。
 *
 * 添加只在「重复任务 + 待办」出现：task/update 不产生事件，运行中会话不会重拉 context，
 * 进行中加进去的凭证不会进 Agent 上下文；补授权走任务对话引用凭证。
 */
export function TaskCredentialCard({
  taskId,
  repoId,
  credentialIds,
  isRecurring,
  isPending,
  canEdit,
}: TaskCredentialCardProps) {
  const updateTask = useTaskStore((state) => state.updateTask)
  const [items, setItems] = useState<TaskCredentialSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draftIds, setDraftIds] = useState<number[]>([])
  const [reloadKey, setReloadKey] = useState(0)
  // 加载中/失败时不提供「添加」：items 不完整时会用整集覆盖，可能丢原有凭证。
  const canAdd = canEdit && isRecurring && isPending && loaded && !failed
  const candidates = useCredentialCandidates(repoId, canAdd)
  const credentialKey = credentialIds.join(',')

  // biome-ignore lint/correctness/useExhaustiveDependencies: credentialKey 是刷新触发器，避免数组身份变化导致死循环
  useEffect(() => {
    const client = getClient()
    if (!client) {
      setLoaded(true)
      return
    }
    let cancelled = false
    setFailed(false)
    setLoaded(false)
    void client.task
      .getCredentials({ id: taskId })
      .then((res) => {
        if (!cancelled) {
          setItems(res.items)
          setLoaded(true)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true)
          setLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [taskId, credentialKey, reloadKey])

  const save = async (ids: number[]) => {
    if (busy) return
    setBusy(true)
    try {
      await updateTask(taskId, { credentialIds: ids })
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  const openPicker = () => {
    setDraftIds(items.map((item) => item.id))
    setPickerOpen(true)
  }

  const toggleDraft = (item: PickerItem) => {
    if (typeof item.id !== 'number') return
    const id = item.id
    setDraftIds((prev) => (prev.includes(id) ? prev.filter((row) => row !== id) : [...prev, id]))
  }

  const confirmPicker = () => {
    setPickerOpen(false)
    void save(draftIds)
  }

  return (
    <FormCard className="mt-5">
      <div className="px-4 py-3.5">
        <div className="text-[13px] text-muted-foreground">任务凭证</div>
        {!loaded ? (
          <div className="mt-2 text-[15px] text-muted-foreground">加载中…</div>
        ) : failed ? (
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="mt-2 text-[15px] text-destructive underline"
          >
            凭证加载失败，点此重试
          </button>
        ) : items.length === 0 ? (
          <div className="mt-2 text-[15px] text-muted-foreground">暂无生效凭证</div>
        ) : (
          <div className="mt-1">
            {items.map((item) => (
              <div key={item.id} className="flex min-h-[44px] items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[15px] text-[#101828]">
                  {item.name}
                </span>
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {sourceTag(item)}
                </span>
                {!item.available && (
                  <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                    已失效
                  </span>
                )}
                {canEdit && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void save(items.filter((row) => row.id !== item.id).map((row) => row.id))
                    }
                    className="shrink-0 text-[13px] font-semibold text-destructive disabled:opacity-50"
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {canEdit && !isPending && (
          <p className="mt-2 text-[12px] text-muted-foreground">
            运行中添加凭证，请在任务对话里引用。
          </p>
        )}
        {canAdd && (
          <button
            type="button"
            onClick={openPicker}
            className="mt-2 flex h-9 w-full items-center justify-center rounded-lg border border-dashed border-border text-[14px] text-muted-foreground active:bg-muted/40"
          >
            + 添加凭证
          </button>
        )}
      </div>
      {canAdd && (
        <PickerModal
          visible={pickerOpen}
          title="添加任务凭证"
          mode="multi"
          items={candidates.items}
          selectedIds={draftIds}
          onToggle={toggleDraft}
          onConfirm={confirmPicker}
          onClose={() => setPickerOpen(false)}
          searchable
          searchPlaceholder="搜索凭证"
          searchEmptyText="没有找到匹配的凭证"
          emptyText="暂无可用凭证"
        />
      )}
    </FormCard>
  )
}

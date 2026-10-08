import { useEffect, useMemo, useState } from 'react'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import type { TaskCredentialSummary } from '@/lib/sdk/modules/task.js'
import { getClient } from '@/services/agent-client'
import { useCredentialCandidates } from './use-credential-candidates.js'

interface TaskCredentialCardProps {
  taskId: number
  repoId: number
  credentialIds: number[]
  isRecurring: boolean
  isPending: boolean
  /** 待办（定义可编辑）时可增删；进行中 / 已关闭只读。 */
  canEdit: boolean
  /** 待办下把本地草稿交给父组件，随定义卡的「保存」提交。 */
  onDraftChange?: (ids: number[]) => void
}

function sourceTag(item: TaskCredentialSummary): string {
  if (item.source === 'auto') return '库级自动授权'
  if (item.source === 'personal') return '个人'
  if (item.source === 'task') return '任务临时'
  return item.ownerRepoName ?? '库'
}

type CredentialRow = { id: number; label: string; tag: string; available: boolean }

/**
 * 任务详情「任务凭证」区，嵌在定义卡内、位于「保存」之上。
 *
 * - 待办（定义可编辑）：增删只改本地草稿，随「保存」一起提交；
 * - 进行中：只读展示（添加走任务对话引用——task/update 不产事件，运行中会话不会重拉 context）；
 * - 已关闭：只读展示。
 */
export function TaskCredentialCard({
  taskId,
  repoId,
  credentialIds,
  isRecurring,
  isPending,
  canEdit,
  onDraftChange,
}: TaskCredentialCardProps) {
  const [items, setItems] = useState<TaskCredentialSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draftIds, setDraftIds] = useState<number[]>([])
  const batched = canEdit && isPending
  const credentialKey = credentialIds.join(',')
  // 加载中/失败时不给「添加」：不完整的集合会被整集提交，可能丢原有凭证。
  const canPick = batched && isRecurring && loaded && !failed
  const candidates = useCredentialCandidates(repoId, canPick)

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
        if (cancelled) return
        setItems(res.items)
        setLoaded(true)
        if (batched) {
          const ids = res.items.map((item) => item.id)
          setDraftIds(ids)
          onDraftChange?.(ids)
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
  }, [taskId, credentialKey, reloadKey, batched, onDraftChange])

  const meta = useMemo(() => {
    const map = new Map<number, Omit<CredentialRow, 'id'>>()
    for (const item of items)
      map.set(item.id, { label: item.name, tag: sourceTag(item), available: item.available })
    for (const item of candidates.items) {
      const id = Number(item.id)
      if (!map.has(id)) map.set(id, { label: item.label, tag: item.tag ?? '', available: true })
    }
    return map
  }, [items, candidates.items])

  const rows: CredentialRow[] = useMemo(() => {
    if (batched)
      return draftIds.map((id) => ({
        id,
        ...(meta.get(id) ?? { label: `#${id}`, tag: '', available: true }),
      }))
    return items.map((item) => ({
      id: item.id,
      label: item.name,
      tag: sourceTag(item),
      available: item.available,
    }))
  }, [batched, draftIds, meta, items])

  const applyDraft = (next: number[]) => {
    setDraftIds(next)
    onDraftChange?.(next)
  }

  const removeRow = (id: number) => {
    applyDraft(draftIds.filter((row) => row !== id))
  }

  const toggleDraft = (item: PickerItem) => {
    if (typeof item.id !== 'number') return
    const id = item.id
    applyDraft(draftIds.includes(id) ? draftIds.filter((row) => row !== id) : [...draftIds, id])
  }

  return (
    <>
      <div className="h-px bg-border mx-4" />
      <div className="px-4 py-3.5">
        <div className="text-[13px] text-muted-foreground">任务凭证</div>
        {!loaded ? (
          <div className="mt-2 text-[15px] text-muted-foreground">凭证加载中…</div>
        ) : failed ? (
          <button
            type="button"
            onClick={() => setReloadKey((value) => value + 1)}
            className="mt-2 text-[15px] text-destructive underline"
          >
            凭证加载失败，点此重试
          </button>
        ) : rows.length === 0 ? (
          <div className="mt-2 text-[15px] text-muted-foreground">暂无生效凭证</div>
        ) : (
          <div className="mt-1">
            {rows.map((row) => (
              <div key={row.id} className="flex min-h-[44px] items-center gap-2">
                <span className="min-w-0 flex-1 text-scroll text-[15px] text-[#101828]">
                  {row.label}
                </span>
                <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {row.tag}
                </span>
                {!row.available && (
                  <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                    已失效
                  </span>
                )}
                {batched && (
                  <button
                    type="button"
                    onClick={() => removeRow(row.id)}
                    className="shrink-0 text-[13px] font-semibold text-destructive"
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
        {!canEdit && <p className="mt-2 text-[12px] text-muted-foreground">已关闭任务只读。</p>}
        {canPick && (
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="mt-2 flex h-9 w-full items-center justify-center rounded-lg border border-dashed border-border text-[14px] text-muted-foreground active:bg-muted/40"
          >
            + 添加凭证
          </button>
        )}
      </div>
      {batched && isRecurring && (
        <PickerModal
          visible={pickerOpen}
          title="添加任务凭证"
          mode="multi"
          items={candidates.items}
          selectedIds={draftIds}
          onToggle={toggleDraft}
          onConfirm={() => setPickerOpen(false)}
          onClose={() => setPickerOpen(false)}
          searchable
          searchPlaceholder="搜索凭证"
          searchEmptyText="没有找到匹配的凭证"
          emptyText="暂无可用凭证"
        />
      )}
    </>
  )
}

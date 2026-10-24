import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { FormCard } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type {
  TaskCredentialSummary,
  TaskCredentialUnavailableReason,
} from '@/lib/sdk/modules/task.js'
import { getClient } from '@/services/agent-client'
import { useCredentialStore } from '@/services/credential-store'

interface TaskCredentialCardProps {
  taskId: number
  closed: boolean
  canEdit: boolean
}

const UNAVAILABLE_TEXT: Record<TaskCredentialUnavailableReason, string> = {
  not_authorized: '未授权',
  task_closed: '任务已关闭',
  team_deleted: '团队已删除',
  owner_disabled: '负责人已停用',
  task_mismatch: '不属于本任务',
  credential_deleted: '已删除',
}

function sourceTag(item: TaskCredentialSummary): string {
  if (item.source === 'personal') return '个人'
  if (item.source === 'task') return '任务临时'
  const team = item.teamName ?? '团队'
  return item.source === 'auto' ? team + ' · 自动' : team
}

export function TaskCredentialCard({ taskId, closed, canEdit }: TaskCredentialCardProps) {
  const navigate = useNavigate()
  const [items, setItems] = useState<TaskCredentialSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [busyId, setBusyId] = useState<number | null>(null)
  const editable = canEdit && !closed

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 是刷新触发器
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
  }, [taskId, reloadKey])

  const reload = () => {
    setReloadKey((value) => value + 1)
    void useCredentialStore.getState().refreshCredentials()
  }

  const handleRevoke = async (item: TaskCredentialSummary) => {
    const client = getClient()
    if (!client) return
    setBusyId(item.id)
    try {
      await client.task.revokeCredential({ taskId, credentialId: item.id })
      toast.success('已移除')
      reload()
    } catch (error) {
      toast.error(errorText(error))
      reload()
    } finally {
      setBusyId(null)
    }
  }

  const handleDeleteTemporary = async (item: TaskCredentialSummary) => {
    setBusyId(item.id)
    try {
      await useCredentialStore.getState().deleteCredential(item.id)
      toast.success('已删除')
      setReloadKey((value) => value + 1)
    } catch (error) {
      toast.error(errorText(error))
      reload()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <FormCard className="mt-5">
      <div className="px-4 py-3.5">
        <div className="text-[13px] text-muted-foreground">任务凭证</div>
        {!loaded ? (
          <div className="mt-2 text-[15px] text-muted-foreground">凭证加载中…</div>
        ) : failed ? (
          <div className="mt-2 flex items-center gap-2">
            <span className="text-[15px] text-destructive">凭证加载失败</span>
            <button type="button" onClick={reload} className="text-[14px] font-medium text-primary">
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="mt-2">
            <div className="text-[15px] text-muted-foreground">暂无生效凭证</div>
            <div className="mt-1 text-[12px] text-muted-foreground">在对话中引用凭证即可授权</div>
          </div>
        ) : (
          <div className="mt-1">
            {items.map((item) => {
              const reason = item.available ? null : item.availableReason
              const temporary = item.source === 'task'
              const itemDeleted = item.availableReason === 'credential_deleted'
              return (
                <div key={item.id} className="flex min-h-[44px] items-center gap-2">
                  <button
                    type="button"
                    disabled={itemDeleted}
                    onClick={() => navigate('/credentials/' + String(item.id) + '/detail')}
                    className="min-w-0 flex-1 truncate text-left text-scroll text-[15px] text-[#101828] disabled:text-muted-foreground"
                  >
                    {item.name}
                  </button>
                  {!itemDeleted && (
                    <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {sourceTag(item)}
                    </span>
                  )}
                  {itemDeleted ? (
                    <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                      已删除
                    </span>
                  ) : (
                    reason && (
                      <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                        {UNAVAILABLE_TEXT[reason]}
                      </span>
                    )
                  )}
                  {editable && (
                    <button
                      type="button"
                      disabled={busyId === item.id}
                      onClick={() =>
                        temporary ? void handleDeleteTemporary(item) : void handleRevoke(item)
                      }
                      className="shrink-0 text-[13px] font-semibold text-destructive disabled:opacity-50"
                    >
                      {temporary ? '删除' : '移除'}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {closed && (
          <p className="mt-2 text-[12px] text-muted-foreground">任务已关闭，任务凭证只读。</p>
        )}
        {!closed && !canEdit && (
          <p className="mt-2 text-[12px] text-muted-foreground">你没有管理任务凭证的权限。</p>
        )}
      </div>
    </FormCard>
  )
}

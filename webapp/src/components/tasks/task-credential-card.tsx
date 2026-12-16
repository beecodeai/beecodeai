import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { PickerGroup, PickerItem } from '@/components/picker-modal.js'
import { PickerModal } from '@/components/picker-modal.js'
import { useCredentialCandidates } from '@/components/tasks/use-credential-candidates.js'
import {
  parseModelProviderPickerId,
  useModelProviderCandidates,
} from '@/components/tasks/use-model-provider-candidates.js'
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
  teamId: number
  closed: boolean
  canEdit: boolean
  /** 是否允许添加：仅「未关闭 + 待办 + 重复任务」。 */
  canAdd?: boolean
}

const UNAVAILABLE_TEXT: Record<TaskCredentialUnavailableReason, string> = {
  not_authorized: '未授权',
  task_closed: '任务已关闭',
  owner_disabled: '负责人已停用',
  task_mismatch: '不属于本任务',
}

function sourceTag(item: TaskCredentialSummary): string {
  if (item.source === 'personal') return '个人'
  if (item.source === 'task') return '任务临时'
  const team = item.teamName ?? '团队'
  return item.source === 'auto' ? team + ' · 自动' : team
}

export function TaskCredentialCard({
  taskId,
  teamId,
  closed,
  canEdit,
  canAdd = false,
}: TaskCredentialCardProps) {
  const navigate = useNavigate()
  const [items, setItems] = useState<TaskCredentialSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [authorizing, setAuthorizing] = useState(false)
  const editable = canEdit && !closed
  const candidates = useCredentialCandidates(teamId, canAdd)
  const modelProviderGroup = useModelProviderCandidates(canAdd && !closed)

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

  // 已有凭证不隐藏：整组照常列出，已授权的置灰标「已添加」。
  const authorizedIds = useMemo(() => new Set(items.map((item) => item.id)), [items])
  const pickerGroups = useMemo<PickerGroup[]>(() => {
    const groups = candidates.groups.map((group) => ({
      ...group,
      items: group.items.map((item) =>
        authorizedIds.has(Number(item.id))
          ? { ...item, disabled: true, disabledDescription: '已添加' }
          : item,
      ),
    }))
    return modelProviderGroup ? [...groups, modelProviderGroup] : groups
  }, [candidates.groups, authorizedIds, modelProviderGroup])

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

  const handleAuthorize = async (item: PickerItem) => {
    if (authorizing) return
    const client = getClient()
    if (!client) return
    const modelProviderId = parseModelProviderPickerId(item.id)
    if (modelProviderId !== null) {
      setAuthorizing(true)
      setPickerOpen(false)
      try {
        await useCredentialStore.getState().createTemporaryCredentialFromModelProvider({
          taskId,
          modelProviderId,
        })
        toast.success('已添加')
        reload()
      } catch (error) {
        toast.error(errorText(error))
        reload()
      } finally {
        setAuthorizing(false)
      }
      return
    }
    if (typeof item.id !== 'number') return
    setAuthorizing(true)
    // 选中即关闭：慢请求时用户也能立刻看到结果去向；成功/失败由 toast 反馈。
    setPickerOpen(false)
    try {
      await client.task.authorizeCredential({ taskId, credentialId: item.id })
      toast.success('已添加')
      reload()
    } catch (error) {
      toast.error(errorText(error))
      reload()
    } finally {
      setAuthorizing(false)
    }
  }

  // 只读态（关闭 / 无权限）一律不给入口，别只依赖调用方传对 canAdd
  const showAdd = canAdd && !closed && canEdit && loaded && !failed
  const candidatesFailed = candidates.error !== null
  // 空态没有信息可看：没有添加入口时整卡不渲染（已关闭 / 无权限）。
  if (loaded && !failed && items.length === 0 && !showAdd) return null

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
        ) : items.length === 0 ? null : (
          <div className="mt-1">
            {items.map((item) => {
              const reason = item.available ? null : item.availableReason
              const temporary = item.source === 'task'
              return (
                <div key={item.id} className="flex min-h-[44px] items-center gap-2">
                  <button
                    type="button"
                    onClick={() => navigate('/credentials/' + String(item.id) + '/detail')}
                    className="min-w-0 flex-1 truncate text-left text-scroll text-[15px] text-[#101828]"
                  >
                    {item.name}
                  </button>
                  <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {sourceTag(item)}
                  </span>
                  {reason && (
                    <span className="shrink-0 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
                      {UNAVAILABLE_TEXT[reason]}
                    </span>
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
        {showAdd && (
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="mt-2 flex h-9 w-full items-center justify-center rounded-lg border border-dashed border-border text-[14px] text-muted-foreground active:bg-muted/40"
          >
            + 添加凭证
          </button>
        )}
      </div>
      <PickerModal
        visible={pickerOpen}
        title="选择任务凭证"
        groups={candidatesFailed ? [] : pickerGroups}
        loading={!candidates.loaded}
        onSelect={(item) => void handleAuthorize(item)}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText={candidatesFailed ? '凭证加载失败' : '暂无可用凭证'}
        emptyAction={
          candidatesFailed
            ? {
                label: '重试',
                onClick: () => void useCredentialStore.getState().refreshCredentials(),
              }
            : pickerGroups.length === 0
              ? {
                  label: '去凭证页新建',
                  onClick: () => navigate('/credentials/create'),
                }
              : undefined
        }
        onClose={() => setPickerOpen(false)}
        // 搜索 + 按团队分组 + 每行带归属：富选择器，桌面走 512 内容对话框。
        desktopDialog
      />
    </FormCard>
  )
}

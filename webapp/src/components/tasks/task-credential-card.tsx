import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { FormCard } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { CredentialUsageItem } from '@/lib/sdk/modules/credential.js'
import type {
  TaskCredentialSummary,
  TaskCredentialUnavailableReason,
} from '@/lib/sdk/modules/task.js'
import { getClient } from '@/services/agent-client'
import { useCredentialStore } from '@/services/credential-store'
import { formatDateTime } from '@/utils/time-format'
import { useCredentialCandidates } from './use-credential-candidates.js'

interface TaskCredentialCardProps {
  taskId: number
  /** 任务已关闭：整卡只读，无添加/移除。 */
  closed: boolean
  /** 人类且能编辑该任务；false 时只读。 */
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

function unavailableText(item: TaskCredentialSummary): string | null {
  if (item.available) return null
  return item.availableReason === null ? null : UNAVAILABLE_TEXT[item.availableReason]
}

/**
 * 任务详情「任务凭证」卡：位于定义卡与操作卡之间。
 *
 * - 卡内动作即时生效（task/authorizeCredential、task/revokeCredential、credential/delete），
 *   不与定义卡的「保存」混在一起；
 * - 行：名称 + 来源徽标（个人 / 团队名 / 团队名 · 自动 / 任务临时）+ 可用状态 + 动作；
 * - 已删除凭证行只显示「已删除」+「移除」，不提供查看/使用；
 * - 最近使用：任务级最近 5 条，只读，不显示正文。
 */
export function TaskCredentialCard({ taskId, closed, canEdit }: TaskCredentialCardProps) {
  const navigate = useNavigate()
  const [items, setItems] = useState<TaskCredentialSummary[]>([])
  const [usage, setUsage] = useState<CredentialUsageItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [usageFailed, setUsageFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)

  const editable = canEdit && !closed
  const candidates = useCredentialCandidates(null, editable)
  const authorized = useMemo(() => new Set(items.map((item) => item.id)), [items])
  // 候选 = 本人个人 + 所有可见团队凭证（含跨团队），排除已在任务里的。
  const pickerItems = useMemo<PickerItem[]>(
    () =>
      candidates.items.filter((item) => typeof item.id !== 'number' || !authorized.has(item.id)),
    [candidates.items, authorized],
  )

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

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 是刷新触发器
  useEffect(() => {
    const client = getClient()
    if (!client?.credential) return
    let cancelled = false
    setUsageFailed(false)
    void client.credential
      .usage({ taskId, limit: 5 })
      .then((res) => {
        if (!cancelled) setUsage(res.items)
      })
      .catch(() => {
        if (!cancelled) setUsageFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [taskId, reloadKey])

  const reload = () => {
    setReloadKey((value) => value + 1)
    // 任务与凭证的授权关系变了：列表 taskCount 必须重拉，不能只改本地行。
    void useCredentialStore.getState().refreshCredentials()
  }

  const handleAuthorize = async (item: PickerItem) => {
    if (typeof item.id !== 'number') return
    const credentialId = item.id
    const client = getClient()
    if (!client) return
    setBusyId(credentialId)
    try {
      await client.task.authorizeCredential({ taskId, credentialId })
      setPickerOpen(false)
      toast.success('已授权')
      reload()
    } catch (error) {
      // 不乐观插入：失败后重拉卡片，显示服务器真实集合。
      toast.error(errorText(error))
      reload()
    } finally {
      setBusyId(null)
    }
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
        <div className="flex items-center justify-between gap-2">
          <div className="text-[13px] text-muted-foreground">任务凭证</div>
          {editable && loaded && !failed && (
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="text-[13px] font-medium text-primary active:opacity-70"
            >
              ＋ 授权凭证
            </button>
          )}
        </div>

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
          <div className="mt-2 text-[15px] text-muted-foreground">暂无生效凭证</div>
        ) : (
          <div className="mt-1">
            {items.map((item) => {
              const reason = unavailableText(item)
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
                        {reason}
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

      <div className="h-px bg-border mx-4" />

      <div className="px-4 py-3.5">
        <div className="text-[13px] text-muted-foreground">最近使用</div>
        {usageFailed ? (
          <div className="mt-2 flex items-center gap-2">
            <span className="text-[15px] text-destructive">使用记录加载失败</span>
            <button type="button" onClick={reload} className="text-[14px] font-medium text-primary">
              重试
            </button>
          </div>
        ) : usage.length === 0 ? (
          <div className="mt-2 text-[15px] text-muted-foreground">暂无使用记录</div>
        ) : (
          <div className="mt-1 space-y-1.5">
            {usage.map((row) => (
              <div key={row.id} className="flex items-center gap-2 text-[14px]">
                <span className="min-w-0 flex-1 truncate text-[#101828]">
                  {row.credentialName ?? '凭证 #' + String(row.credentialId)}
                </span>
                <span className="shrink-0 text-[12px] text-muted-foreground">
                  {[row.agentName, row.computerName].filter(Boolean).join(' · ') || '—'}
                </span>
                <span className="shrink-0 text-[12px] text-muted-foreground">
                  {formatDateTime(row.createdAt)}
                </span>
                <span
                  className={
                    row.outcome === 'success'
                      ? 'shrink-0 text-[12px] text-emerald-600'
                      : 'shrink-0 text-[12px] text-destructive'
                  }
                >
                  {row.outcome === 'success' ? '成功' : '失败'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <PickerModal
        visible={pickerOpen}
        title="授权任务凭证"
        items={pickerItems}
        selectedId={null}
        onSelect={(item) => void handleAuthorize(item)}
        onClose={() => setPickerOpen(false)}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText="暂无可授权的凭证"
      />
    </FormCard>
  )
}

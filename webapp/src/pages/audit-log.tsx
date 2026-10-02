import { AlertCircle, ChevronDown, Loader2, Lock, RefreshCw, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Badge, Button, Drawer, DrawerContent, DrawerTitle, Input } from '@/components/ui'
import type { AuditEvent, AuditFields, AuditOutcome } from '@/lib/schemas/audit-api'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import {
  type AuditFilters,
  type AuditTimePreset,
  defaultFilters,
  isDefaultFilters,
  resolveTimeRange,
  useAuditStore,
} from '@/services/audit-store'
import { useComputerStore } from '@/services/computer-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'

// ─── 展示目录（服务端 AUDITED_METHODS / targetType 是权威，这里只做筛选便利项）───

export const AUDIT_ACTION_GROUPS: ReadonlyArray<{ label: string; actions: readonly string[] }> = [
  {
    label: '账号与认证',
    actions: [
      'auth/bootstrap',
      'user/setSuperAdmin',
      'user/disable',
      'user/createInvite',
      'user/createPasswordReset',
      'user/revokeAccountAction',
      'user/revokeSessions',
      'auth/login',
      'auth/logout',
      'auth/changePassword',
      'auth/completePasswordReset',
      'auth/completeInvite',
    ],
  },
  {
    label: '设备与智能体',
    actions: [
      'computer/create',
      'computer/delete',
      'computer/installConfig',
      'computer/upgradeDaemon',
      'computer/runtimeInstall',
      'daemon/computer/enroll',
      'agent/create',
      'agent/update',
      'agent/delete',
    ],
  },
  {
    label: '代码库',
    actions: [
      'repo/create',
      'repo/update',
      'repo/delete',
      'repo/addMember',
      'repo/removeMember',
      'repo/addAgent',
      'repo/removeAgent',
      'repo/removeCredentialShare',
      'repo/setCredentialAutoMaterialize',
    ],
  },
  {
    label: '凭证与模型',
    actions: [
      'credential/create',
      'credential/update',
      'credential/save',
      'credential/delete',
      'credential/reveal',
      'daemon/credential/materialize',
      'daemon/provider/materialize',
      'modelProvider/create',
      'modelProvider/update',
      'modelProvider/delete',
      'modelProvider/reveal',
    ],
  },
  {
    label: '系统运维',
    actions: ['audit/list', 'serverConfig/update', 'search/rebuild'],
  },
]

export const AUDIT_TARGET_TYPES: readonly string[] = [
  'accountAction',
  'agent',
  'audit',
  'computer',
  'credential',
  'modelProvider',
  'repo',
  'searchRebuild',
  'serverConfig',
  'user',
]

export const AUDIT_TIME_PRESETS: ReadonlyArray<{ value: AuditTimePreset; label: string }> = [
  { value: 'today', label: '今天' },
  { value: 'last7d', label: '近 7 天' },
  { value: 'last30d', label: '近 30 天' },
  { value: 'custom', label: '自定义' },
]

export const AUDIT_OUTCOME_LABEL: Record<AuditOutcome, string> = {
  success: '成功',
  failure: '失败',
}

// ─── 纯格式化函数（单测覆盖） ───────────────────────────────────────────────

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 列表用紧凑时间：当年 MM-DD HH:mm，跨年补年份。 */
export function formatAuditTime(ms: number): string {
  const date = new Date(ms)
  const base = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return date.getFullYear() === new Date().getFullYear() ? base : `${date.getFullYear()}-${base}`
}

/** 详情用完整时间。 */
export function formatAuditDateTime(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatFieldValue(value: unknown): string {
  if (value === undefined || value === null) return '—'
  if (Array.isArray(value))
    return value.length === 0 ? '—' : value.map((item) => String(item)).join(', ')
  if (typeof value === 'boolean') return value ? '是' : '否'
  return String(value)
}

export interface AuditDiffRow {
  field: string
  before: string
  after: string
}

/** before/after 合并成「字段 / 变更前 / 变更后」；xxxChanged=true 归一成字段 xxx +「已变更」。 */
export function diffRows(row: AuditEvent): AuditDiffRow[] {
  const before = (row.before ?? {}) as AuditFields
  const after = (row.after ?? {}) as AuditFields
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort()
  return keys.map((key) => {
    if (key.endsWith('Changed') && after[key] === true) {
      return {
        field: key.slice(0, 'Changed'.length * -1),
        before: formatFieldValue(before[key]),
        after: '已变更',
      }
    }
    return {
      field: key,
      before: formatFieldValue(before[key]),
      after: formatFieldValue(after[key]),
    }
  })
}

/** 操作人：名称快照优先；anonymous → 未知用户；无快照按 id/类型回落。 */
export function actorPrimary(row: AuditEvent): string {
  if (row.actorName) return row.actorName
  if (row.actorType === 'anonymous') return '未知用户'
  if (row.actorUserId !== null) return `用户 #${row.actorUserId}`
  if (row.actorAgentId !== null) return `智能体 #${row.actorAgentId}`
  return '未知用户'
}

/** 对象：名称快照优先；数字 id → 类型 #id，非数字 targetId 原样显示。 */
export function targetPrimary(row: AuditEvent): string {
  if (row.targetName) return row.targetName
  if (row.targetId === null) return row.targetType
  return /^\d+$/.test(row.targetId) ? `${row.targetType} #${row.targetId}` : row.targetId
}

function dateInputValue(ms: number | null): string {
  if (ms === null) return ''
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function parseDateInput(value: string): number | null {
  if (!value) return null
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) return null
  return new Date(year, month - 1, day).getTime()
}

function outcomeBadge(row: AuditEvent) {
  return row.outcome === 'failure' ? (
    <Badge variant="outline" className="border-rose-200 bg-rose-50 text-rose-700">
      失败
    </Badge>
  ) : (
    <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-emerald-700">
      成功
    </Badge>
  )
}

// ─── 页面 ───────────────────────────────────────────────────────────────────

export function AuditLogPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true

  const status = useAuditStore((state) => state.status)
  const items = useAuditStore((state) => state.items)
  const hasMore = useAuditStore((state) => state.hasMore)
  const error = useAuditStore((state) => state.error)
  const errorCode = useAuditStore((state) => state.errorCode)
  const loadingMore = useAuditStore((state) => state.loadingMore)
  const loadMoreError = useAuditStore((state) => state.loadMoreError)
  const filters = useAuditStore((state) => state.filters)
  const load = useAuditStore((state) => state.load)
  const loadMore = useAuditStore((state) => state.loadMore)
  const applyFilters = useAuditStore((state) => state.applyFilters)
  const resetFilters = useAuditStore((state) => state.resetFilters)

  const [filterOpen, setFilterOpen] = useState(false)
  const [detail, setDetail] = useState<AuditEvent | null>(null)

  useEffect(() => {
    if (isSuperAdmin) void load()
  }, [isSuperAdmin, load])

  if (!isSuperAdmin) return <PermissionDeniedPage />

  const denied = errorCode === 'PermissionDenied'
  const showInitialLoading = status === 'loading' && items.length === 0
  const showError = status === 'error' && !denied
  const showEmpty = status === 'ready' && items.length === 0

  return (
    <PageLayout>
      <PageHeader title="审计日志" backButton="/home?tab=profile" />
      <FilterSummaryBar filters={filters} onOpen={() => setFilterOpen(true)} />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {denied ? (
          <PermissionDeniedBody />
        ) : showInitialLoading ? (
          <CenteredState
            icon={<Loader2 size={20} className="animate-spin" />}
            text="正在读取审计日志"
          />
        ) : showError ? (
          <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 px-6 text-center">
            <AlertCircle size={36} className="text-rose-500" />
            <p className="text-sm text-muted-foreground">{error ?? '加载审计日志失败'}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw size={15} className="mr-1.5" />
              重试
            </Button>
          </div>
        ) : showEmpty && isDefaultFilters(filters) ? (
          <CenteredState icon={<AuditEmptyIcon />} text="暂无审计记录" />
        ) : showEmpty ? (
          <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 px-6 text-center">
            <AuditEmptyIcon />
            <p className="text-sm text-muted-foreground">没有符合条件的记录</p>
            <Button variant="outline" size="sm" onClick={() => void resetFilters()}>
              清空筛选
            </Button>
          </div>
        ) : (
          <div data-testid="audit-list" className="divide-y divide-border">
            {items.map((row) => (
              <button
                type="button"
                key={row.id}
                onClick={() => setDetail(row)}
                className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors active:bg-muted"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold text-foreground">
                    {row.action}
                  </div>
                  <div className="mt-0.5 truncate text-[13px] text-muted-foreground">
                    {actorPrimary(row)} · {targetPrimary(row)}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-xs text-muted-foreground">
                    {formatAuditTime(row.createdAt)}
                  </span>
                  {outcomeBadge(row)}
                </div>
              </button>
            ))}
            <div className="px-4 py-3">
              {loadMoreError ? (
                <div className="flex items-center justify-center gap-2 text-sm text-rose-600">
                  <span>{loadMoreError}</span>
                  <button
                    type="button"
                    className="font-semibold underline"
                    onClick={() => void loadMore()}
                  >
                    重试
                  </button>
                </div>
              ) : hasMore ? (
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore ? <Loader2 size={16} className="animate-spin" /> : '加载更多'}
                </Button>
              ) : (
                <div className="h-2" />
              )}
            </div>
          </div>
        )}
      </div>

      <FilterDrawer
        open={filterOpen}
        filters={filters}
        onClose={() => setFilterOpen(false)}
        onApply={(next) => {
          setFilterOpen(false)
          void applyFilters(next)
        }}
      />
      <DetailDrawer row={detail} onClose={() => setDetail(null)} />
    </PageLayout>
  )
}

function CenteredState({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 px-6 text-center">
      {icon}
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  )
}

function AuditEmptyIcon() {
  return (
    <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-muted">
      <span className="text-xl text-muted-foreground">☐</span>
    </div>
  )
}

function PermissionDeniedPage() {
  return (
    <PageLayout>
      <PageHeader title="审计日志" backButton="/home?tab=profile" />
      <PermissionDeniedBody />
    </PageLayout>
  )
}

function PermissionDeniedBody() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Lock size={28} />
      </div>
      <p className="text-sm font-semibold text-foreground">你没有权限查看审计日志</p>
      <p className="text-xs text-muted-foreground">审计日志仅超级管理员可查看</p>
    </div>
  )
}

function FilterSummaryBar({ filters, onOpen }: { filters: AuditFilters; onOpen: () => void }) {
  const users = useUserStore((state) => state.users)
  const agents = useAgentStore((state) => state.agents)
  const timeLabel =
    AUDIT_TIME_PRESETS.find((preset) => preset.value === filters.timePreset)?.label ?? '近 7 天'
  const operator =
    filters.actorUserId !== null
      ? (users.find((user) => user.id === filters.actorUserId)?.displayName ??
        `用户 #${filters.actorUserId}`)
      : filters.actorAgentId !== null
        ? (agents.find((agent) => agent.id === filters.actorAgentId)?.name ??
          `智能体 #${filters.actorAgentId}`)
        : null
  return (
    <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-4 py-2.5">
      <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
        {timeLabel}
      </span>
      <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
        {filters.outcome === null ? '全部结果' : AUDIT_OUTCOME_LABEL[filters.outcome]}
      </span>
      {operator && (
        <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
          {operator}
        </span>
      )}
      {filters.action && (
        <span className="max-w-[160px] shrink-0 truncate rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
          {filters.action}
        </span>
      )}
      {filters.targetType && (
        <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
          {filters.targetType}
        </span>
      )}
      <button
        type="button"
        onClick={onOpen}
        className="ml-auto shrink-0 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground"
      >
        筛选
      </button>
    </div>
  )
}

// ─── 筛选 Drawer ───────────────────────────────────────────────────────────

interface FilterDraft {
  timePreset: AuditTimePreset
  customFrom: string
  customTo: string
  actorUserId: number | null
  actorAgentId: number | null
  action: string | null
  targetType: string | null
  targetId: string
  outcome: AuditOutcome | null
}

function filtersToDraft(filters: AuditFilters): FilterDraft {
  return {
    timePreset: filters.timePreset,
    customFrom: filters.timePreset === 'custom' ? dateInputValue(filters.from) : '',
    customTo:
      filters.timePreset === 'custom' && filters.to !== null
        ? dateInputValue(filters.to - 24 * 60 * 60 * 1000)
        : '',
    actorUserId: filters.actorUserId,
    actorAgentId: filters.actorAgentId,
    action: filters.action,
    targetType: filters.targetType,
    targetId: filters.targetId ?? '',
    outcome: filters.outcome,
  }
}

function draftToFilters(draft: FilterDraft): AuditFilters {
  const { from, to } = resolveTimeRange(
    draft.timePreset,
    parseDateInput(draft.customFrom),
    parseDateInput(draft.customTo),
  )
  return {
    timePreset: draft.timePreset,
    from,
    to,
    actorUserId: draft.actorUserId,
    actorAgentId: draft.actorAgentId,
    action: draft.action,
    targetType: draft.targetType,
    targetId: draft.targetId.trim() === '' ? null : draft.targetId.trim(),
    outcome: draft.outcome,
  }
}

function defaultDraft(): FilterDraft {
  return filtersToDraft(defaultFilters())
}

function FilterDrawer({
  open,
  filters,
  onClose,
  onApply,
}: {
  open: boolean
  filters: AuditFilters
  onClose: () => void
  onApply: (filters: AuditFilters) => void
}) {
  const [draft, setDraft] = useState<FilterDraft>(defaultDraft)
  const [operatorOpen, setOperatorOpen] = useState(false)
  const [actionOpen, setActionOpen] = useState(false)
  const [targetOpen, setTargetOpen] = useState(false)

  const users = useUserStore((state) => state.users)
  const agents = useAgentStore((state) => state.agents)
  const computers = useComputerStore((state) => state.computers)

  useEffect(() => {
    if (open) setDraft(filtersToDraft(filters))
  }, [open, filters])

  const operatorItems: PickerItem[] = useMemo(
    () => [
      ...users.map((user) => ({
        id: `user:${user.id}`,
        label: user.displayName,
        subtitle: user.email,
        badge: '用户',
      })),
      ...agents.map((agent) => ({
        id: `agent:${agent.id}`,
        label: agent.name,
        subtitle: computers.find((computer) => computer.id === agent.computerId)?.name,
        badge: '智能体',
      })),
    ],
    [users, agents, computers],
  )
  const operatorSelectedId =
    draft.actorUserId !== null
      ? `user:${draft.actorUserId}`
      : draft.actorAgentId !== null
        ? `agent:${draft.actorAgentId}`
        : null
  const operatorText =
    draft.actorUserId !== null
      ? (users.find((user) => user.id === draft.actorUserId)?.displayName ??
        `用户 #${draft.actorUserId}`)
      : draft.actorAgentId !== null
        ? (agents.find((agent) => agent.id === draft.actorAgentId)?.name ??
          `智能体 #${draft.actorAgentId}`)
        : '选择用户 / 智能体'

  const targetItems: PickerItem[] = [
    { id: 'ALL', label: '全部类型' },
    ...AUDIT_TARGET_TYPES.map((type) => ({ id: type, label: type })),
  ]

  return (
    <Drawer open={open} onOpenChange={(next) => !next && onClose()}>
      <DrawerContent className="max-h-[88vh]">
        <DrawerTitle className="px-4 pt-3 text-center">筛选</DrawerTitle>
        <div className="flex-1 overflow-auto px-4 py-3">
          <FilterField label="时间范围">
            <div className="flex flex-wrap gap-2">
              {AUDIT_TIME_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.value}
                  onClick={() => setDraft((current) => ({ ...current, timePreset: preset.value }))}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-[13px]',
                    draft.timePreset === preset.value
                      ? 'border-primary bg-primary/10 font-semibold text-primary'
                      : 'border-border text-foreground',
                  )}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            {draft.timePreset === 'custom' && (
              <div className="mt-2 flex items-center gap-2">
                <Input
                  type="date"
                  value={draft.customFrom}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, customFrom: event.target.value }))
                  }
                />
                <span className="text-muted-foreground">~</span>
                <Input
                  type="date"
                  value={draft.customTo}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, customTo: event.target.value }))
                  }
                />
              </div>
            )}
          </FilterField>

          <FilterField label="操作人">
            <SelectorButton text={operatorText} onClick={() => setOperatorOpen(true)} />
            {draft.actorUserId !== null && (
              <p className="mt-1 text-[11px] text-muted-foreground">含其名下智能体</p>
            )}
          </FilterField>

          <FilterField label="动作（分组，单选）">
            <SelectorButton text={draft.action ?? '全部动作'} onClick={() => setActionOpen(true)} />
          </FilterField>

          <FilterField label="对象">
            <div className="flex items-center gap-2">
              <div className="flex-1">
                <SelectorButton
                  text={draft.targetType ?? '全部类型'}
                  onClick={() => setTargetOpen(true)}
                />
              </div>
              <div className="flex-1">
                <Input
                  value={draft.targetId}
                  disabled={draft.targetType === null}
                  placeholder="对象 ID（可选）"
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, targetId: event.target.value }))
                  }
                />
              </div>
            </div>
          </FilterField>

          <FilterField label="结果">
            <div className="flex gap-2">
              {[
                { value: null as AuditOutcome | null, label: '全部' },
                { value: 'success' as AuditOutcome, label: '成功' },
                { value: 'failure' as AuditOutcome, label: '失败' },
              ].map((option) => (
                <button
                  type="button"
                  key={option.label}
                  onClick={() => setDraft((current) => ({ ...current, outcome: option.value }))}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-[13px]',
                    draft.outcome === option.value
                      ? 'border-primary bg-primary/10 font-semibold text-primary'
                      : 'border-border text-foreground',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </FilterField>
        </div>

        <div className="flex shrink-0 gap-3 border-t border-border p-4">
          <Button variant="outline" className="flex-1" onClick={() => setDraft(defaultDraft())}>
            重置
          </Button>
          <Button className="flex-1" onClick={() => onApply(draftToFilters(draft))}>
            应用
          </Button>
        </div>

        <PickerModal
          visible={operatorOpen}
          title="选择操作人"
          description="选择用户会同时包含其名下智能体的操作"
          items={operatorItems}
          selectedId={operatorSelectedId}
          onSelect={(item) => {
            const [kind, rawId] = String(item.id).split(':')
            const id = Number(rawId)
            setDraft((current) =>
              kind === 'user'
                ? { ...current, actorUserId: id, actorAgentId: null }
                : { ...current, actorUserId: null, actorAgentId: id },
            )
          }}
          onClose={() => setOperatorOpen(false)}
        />
        <ActionPickerSheet
          visible={actionOpen}
          selected={draft.action}
          onSelect={(action) => setDraft((current) => ({ ...current, action }))}
          onClose={() => setActionOpen(false)}
        />
        <PickerModal
          visible={targetOpen}
          title="选择对象类型"
          items={targetItems}
          selectedId={draft.targetType ?? 'ALL'}
          onSelect={(item) =>
            setDraft((current) => ({
              ...current,
              targetType: item.id === 'ALL' ? null : String(item.id),
              targetId: item.id === 'ALL' ? '' : current.targetId,
            }))
          }
          onClose={() => setTargetOpen(false)}
        />
      </DrawerContent>
    </Drawer>
  )
}

function FilterField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-4">
      <div className="mb-1.5 text-xs text-muted-foreground">{label}</div>
      {children}
    </div>
  )
}

function SelectorButton({ text, onClick }: { text: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center justify-between rounded-lg border border-border px-3 py-2.5 text-left text-[14px] text-foreground"
    >
      <span className="min-w-0 truncate">{text}</span>
      <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
    </button>
  )
}

// ─── 动作选择（分组 + 搜索） ───────────────────────────────────────────────

export function ActionPickerSheet({
  visible,
  selected,
  onSelect,
  onClose,
}: {
  visible: boolean
  selected: string | null
  onSelect: (action: string | null) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!visible) return
    setQuery('')
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible])

  const normalized = query.trim().toLowerCase()
  const groups = AUDIT_ACTION_GROUPS.map((group) => ({
    label: group.label,
    actions: group.actions.filter(
      (action) => normalized === '' || action.toLowerCase().includes(normalized),
    ),
  })).filter((group) => group.actions.length > 0)

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="选择动作"
      className={cn(
        'pointer-events-auto fixed inset-0 z-[60] transition-colors duration-200',
        visible ? 'visible bg-black/40' : 'invisible bg-black/0',
      )}
      onClick={onClose}
    >
      <div
        className={cn(
          'absolute bottom-0 left-0 right-0 flex max-h-[70vh] min-h-[45vh] flex-col rounded-t-2xl bg-background transition-transform duration-200',
          visible ? 'translate-y-0' : 'translate-y-full',
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 justify-center pt-2 pb-1">
          <div className="h-1 w-10 rounded-full bg-muted-foreground/30" />
        </div>
        <h3 className="shrink-0 px-4 py-3 text-center text-[17px] font-semibold">选择动作</h3>
        <div className="shrink-0 px-4 pb-2">
          <div className="relative">
            <Search
              size={15}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              placeholder="搜索 method"
              className="pl-9"
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>
        <div className="flex-1 overflow-auto">
          <button
            type="button"
            className="w-full px-4 py-3 text-left text-[15px] active:bg-muted"
            onClick={() => {
              onSelect(null)
              onClose()
            }}
          >
            全部动作
          </button>
          {groups.map((group) => (
            <div key={group.label}>
              <div className="bg-muted/60 px-4 py-1.5 text-xs font-medium text-muted-foreground">
                {group.label}
              </div>
              {group.actions.map((action) => (
                <button
                  type="button"
                  key={action}
                  className={cn(
                    'w-full px-4 py-3 text-left text-[15px] active:bg-muted',
                    action === selected && 'font-semibold text-primary',
                  )}
                  onClick={() => {
                    onSelect(action)
                    onClose()
                  }}
                >
                  {action}
                </button>
              ))}
            </div>
          ))}
          {groups.length === 0 && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">没有匹配的动作</p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ─── 详情 Drawer ───────────────────────────────────────────────────────────

function DetailDrawer({ row, onClose }: { row: AuditEvent | null; onClose: () => void }) {
  const users = useUserStore((state) => state.users)
  const getTask = useTaskStore((state) => state.getTask)
  const diffs = row ? diffRows(row) : []

  return (
    <Drawer open={row !== null} onOpenChange={(next) => !next && onClose()}>
      <DrawerContent className="max-h-[88vh]">
        <DrawerTitle className="px-4 pt-3 text-center">审计详情</DrawerTitle>
        {row && (
          <div className="flex-1 overflow-auto px-4 py-3">
            <DetailRow label="时间" value={formatAuditDateTime(row.createdAt)} />
            <DetailRow
              label="操作人"
              value={
                row.actorType === 'agent' ? `${actorPrimary(row)} · 智能体` : actorPrimary(row)
              }
            />
            {row.actorAgentId !== null && (
              <DetailRow
                label="所属用户"
                value={
                  row.actorUserId !== null
                    ? (users.find((user) => user.id === row.actorUserId)?.displayName ??
                      `用户 #${row.actorUserId}`)
                    : '—'
                }
              />
            )}
            {row.actorTaskId !== null && (
              <DetailRow
                label="所属任务"
                value={getTask(row.actorTaskId)?.title ?? `任务 #${row.actorTaskId}`}
              />
            )}
            <DetailRow label="动作" value={row.action} />
            <DetailRow label="对象" value={targetPrimary(row)} />
            <DetailRow label="结果" value={AUDIT_OUTCOME_LABEL[row.outcome]} />
            {row.outcome === 'failure' && (
              <>
                {row.errorCode && <DetailRow label="错误码" value={row.errorCode} />}
                {row.errorMessage && <DetailRow label="错误信息" value={row.errorMessage} />}
              </>
            )}
            {row.requestId && <DetailRow label="请求 ID" value={row.requestId} />}
            {row.sourceIp && <DetailRow label="来源 IP" value={row.sourceIp} />}
            {diffs.length > 0 && (
              <div className="mt-3">
                <div className="mb-1.5 text-xs text-muted-foreground">变更内容</div>
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr className="text-left text-xs text-muted-foreground">
                      <th className="border-b border-border py-1.5 pr-2 font-medium">字段</th>
                      <th className="border-b border-border py-1.5 pr-2 font-medium">变更前</th>
                      <th className="border-b border-border py-1.5 font-medium">变更后</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diffs.map((diff) => (
                      <tr key={diff.field} className="align-top">
                        <td className="break-all border-b border-border/60 py-1.5 pr-2 text-foreground">
                          {diff.field}
                        </td>
                        <td className="break-all border-b border-border/60 py-1.5 pr-2 text-muted-foreground">
                          {diff.before}
                        </td>
                        <td className="break-all border-b border-border/60 py-1.5 text-foreground">
                          {diff.after}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </DrawerContent>
    </Drawer>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-3 border-b border-border/60 py-2 text-[13px]">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-all text-foreground">{value}</span>
    </div>
  )
}

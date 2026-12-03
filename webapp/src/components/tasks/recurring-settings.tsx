/**
 * RecurringSettings — 重复任务配置面板（嵌入 TaskForm）
 *
 * 两层结构：
 * - 重复设置（不重复 / 手动触发 / 定时触发）
 * - 定时触发时显示「触发规则」入口 → 打开 RRuleBuilder Drawer 可视化构造 RRULE
 *
 * 状态用 RRuleDraft 承载定时规则。手动触发 / 不重复时 draft 强制为 manual。
 */

import { Clock, Repeat, User } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { RRuleBuilder } from '@/components/tasks/rrule-builder'
import {
  createDefaultDraft,
  draftToSummary,
  type RRuleDraft,
  rruleToDraft,
} from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'
import { type AgentConfig, isEligibleAgent } from '@/services/agent-store'
import { getComputerOwnedAgentLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'

// ─── Types ─────────────────────────────────────────────────────────

export type TriggerMode = 'manual' | 'scheduled'

export interface RecurringFormState {
  isRecurring: boolean
  triggerMode: TriggerMode
  /** RRuleDraft；triggerMode='manual' 时强制为 { kind: 'manual' } */
  draft: RRuleDraft
  recurringAgentId: number | null
}

interface RecurringSettingsProps {
  state: RecurringFormState
  onChange: (state: RecurringFormState) => void
  agents: AgentConfig[]
  disabled?: boolean
  /** 本任务已有成员（agentIds ∪ pausedAgentIds ∪ recurringAgentIds），用于候选过滤 */
  taskMemberAgentIds?: number[]
  teamAgentIds?: number[]
  /** 当前代码库，用于候选过滤（repos.agentIds） */
  repoId?: number | null
  /** POC：隐藏「默认执行智能体」行（新创建层由正文 @ 分配） */
  hideAgentPicker?: boolean
}

// ─── Helpers ───────────────────────────────────────────────────────

/** 校验表单状态，返回错误消息或 null */
export function validateRecurringState(state: RecurringFormState): string | null {
  if (!state.isRecurring) return null
  if (!state.recurringAgentId) return '请选择默认执行智能体'
  return null
}

export const DEFAULT_RECURRING_STATE: RecurringFormState = {
  isRecurring: false,
  triggerMode: 'manual',
  draft: { kind: 'manual' },
  recurringAgentId: null,
}

/** 从任务字段还原 RecurringFormState（正确反向解析 RRULE）。 */
export function recurringStateFromData(data: {
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  recurringAgentIds?: number[]
}): RecurringFormState {
  if (!data.isRecurring) return DEFAULT_RECURRING_STATE
  return {
    isRecurring: true,
    triggerMode: data.recurrenceRule ? 'scheduled' : 'manual',
    draft: rruleToDraft(data.recurrenceRule ?? null, data.dtstart ?? null),
    recurringAgentId: data.recurringAgentIds?.[0] ?? null,
  }
}

export function getExecutableAgents(agents: AgentConfig[]): AgentConfig[] {
  return agents
}

// ─── Component ─────────────────────────────────────────────────────

export function RecurringSettings({
  state,
  onChange,
  agents,
  disabled = false,
  taskMemberAgentIds,
  teamAgentIds,
  repoId,
  hideAgentPicker = false,
}: RecurringSettingsProps) {
  const [agentSheetOpen, setAgentSheetOpen] = useState(false)
  const [builderOpen, setBuilderOpen] = useState(false)
  const computers = useComputerStore((computerState) => computerState.computers)
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const eligibleAgents = useMemo(() => {
    const liveComputerIds = new Set(computers.map((computer) => computer.id))
    return agents.filter((agent) => isEligibleAgent(agent, liveComputerIds))
  }, [agents, computers])
  const fetchRepo = useRepoStore((store) => store.fetchRepo)
  // 代码库智能体只在 repo/get 详情里；进入表单时按需拉取（与 @ 成员选择器同做法）。
  useEffect(() => {
    if (repoId == null) return
    void fetchRepo(repoId).catch(() => undefined)
  }, [repoId, fetchRepo])
  // 与 @ 成员选择器同口径：本任务成员 ∪ {候选投影里：代码库的 ∪ 自己拥有的}；当前已选始终保留可见。
  const executableAgents = useMemo(() => {
    const eligibleIds = new Set(eligibleAgents.map((agent) => agent.id))
    const hasContext = taskMemberAgentIds !== undefined || repoId != null
    if (!hasContext) return getExecutableAgents(eligibleAgents)
    const allowed = new Set<number>(taskMemberAgentIds ?? [])
    for (const agentId of teamAgentIds ?? []) if (eligibleIds.has(agentId)) allowed.add(agentId)
    for (const agent of eligibleAgents) {
      const computer = computers.find((item) => item.id === agent.computerId)
      if (computer && computer.ownerUserId === currentUserId) allowed.add(agent.id)
    }
    if (state.recurringAgentId != null) allowed.add(state.recurringAgentId)
    return agents.filter(
      (agent) =>
        allowed.has(agent.id) && (eligibleIds.has(agent.id) || agent.id === state.recurringAgentId),
    )
  }, [
    agents,
    eligibleAgents,
    taskMemberAgentIds,
    teamAgentIds,
    repoId,
    computers,
    currentUserId,
    state.recurringAgentId,
  ])

  const update = (patch: Partial<RecurringFormState>) => {
    onChange({ ...state, ...patch })
  }

  const selectedAgent = executableAgents.find((a) => a.id === state.recurringAgentId)
  const draftForBuilder = state.triggerMode === 'scheduled' ? state.draft : null
  const preview = draftToSummary(state.draft, 'full')

  return (
    <div className="px-4 py-3.5">
      {/* ── 重复设置 ── */}
      <div className="text-[13px] text-muted-foreground mb-2">重复设置</div>
      <div className="flex gap-2 mb-3">
        <RadioPill
          label="不重复"
          selected={!state.isRecurring}
          onClick={() =>
            update({
              isRecurring: false,
              triggerMode: 'manual',
              draft: { kind: 'manual' },
              recurringAgentId: null,
            })
          }
          disabled={disabled}
        />
        <RadioPill
          label="手动触发"
          selected={state.isRecurring && state.triggerMode === 'manual'}
          onClick={() =>
            update({
              isRecurring: true,
              triggerMode: 'manual',
              draft: { kind: 'manual' },
            })
          }
          disabled={disabled}
          icon={<User size={14} />}
        />
        <RadioPill
          label="定时触发"
          selected={state.isRecurring && state.triggerMode === 'scheduled'}
          onClick={() =>
            update({
              isRecurring: true,
              triggerMode: 'scheduled',
              draft: state.draft.kind === 'manual' ? createDefaultDraft() : state.draft,
            })
          }
          disabled={disabled}
          icon={<Clock size={14} />}
        />
      </div>

      {/* ── 重复任务展开区域 ── */}
      {state.isRecurring && (
        <div className="space-y-3 pl-1">
          {/* 触发规则入口（仅定时触发） */}
          {state.triggerMode === 'scheduled' && (
            <div>
              <div className="text-[12px] text-muted-foreground mb-1.5">触发规则</div>
              <button
                type="button"
                disabled={disabled}
                onClick={() => setBuilderOpen(true)}
                className={cn(
                  'w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-left transition-colors',
                  'border-border bg-background',
                  !disabled && 'active:bg-muted/40',
                  disabled && 'opacity-60 cursor-not-allowed',
                )}
              >
                <span className="flex-1 text-[14px] text-foreground truncate">{preview}</span>
                <Repeat size={14} className="text-muted-foreground shrink-0" />
              </button>
            </div>
          )}

          {/* 默认执行 Agent */}
          <div style={{ display: hideAgentPicker ? 'none' : undefined }}>
            <div className="text-[12px] text-muted-foreground mb-1.5">
              默认执行智能体 <span className="text-destructive">*</span>
            </div>
            <button
              type="button"
              disabled={disabled}
              onClick={() => setAgentSheetOpen(true)}
              className={cn(
                'w-full flex items-center gap-2 px-3 py-2.5 rounded-xl border text-left transition-colors',
                state.recurringAgentId ? 'border-primary/30 bg-primary/5' : 'border-border',
                !disabled && 'active:bg-muted/50',
                disabled && 'opacity-60 cursor-not-allowed',
              )}
            >
              <User size={16} className="text-muted-foreground shrink-0" />
              <span
                className={cn(
                  'flex-1 text-[15px] truncate',
                  state.recurringAgentId ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                {selectedAgent
                  ? getComputerOwnedAgentLabel(selectedAgent, computers)
                  : '选择智能体'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Agent 选择 Modal（单选） */}
      <PickerModal
        visible={agentSheetOpen}
        title="选择默认执行智能体"
        items={executableAgents.map(
          (a): PickerItem => ({
            id: a.id,
            label: getComputerOwnedAgentLabel(a, computers),
            subtitle: undefined,
          }),
        )}
        selectedId={state.recurringAgentId}
        onSelect={(item) => {
          if (typeof item.id === 'number') update({ recurringAgentId: item.id })
        }}
        onClose={() => setAgentSheetOpen(false)}
        emptyText="还没有智能体"
      />

      {/* RRuleBuilder Drawer */}
      <RRuleBuilder
        open={builderOpen}
        initialValue={draftForBuilder}
        onClose={() => setBuilderOpen(false)}
        onConfirm={(newDraft) => {
          update({ draft: newDraft })
          setBuilderOpen(false)
        }}
      />
    </div>
  )
}

// ─── RadioPill — 胶囊单选按钮 ─────────────────────────────────────

export function RadioPill({
  label,
  selected,
  onClick,
  disabled,
  icon,
  className,
  variant = 'solid',
}: {
  label: string
  selected: boolean
  onClick: () => void
  disabled?: boolean
  icon?: React.ReactNode
  className?: string
  /** solid：主色实心（默认）；soft：浅主色底 + 主色字，给弹层里的模式选择，避免和底部确认按钮抢焦点。 */
  variant?: 'solid' | 'soft'
}) {
  const selectedStyle =
    variant === 'soft'
      ? 'bg-[#EAF3FE] text-[#1976D2] border border-[#1976D2]'
      : 'bg-primary text-primary-foreground'
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex items-center justify-center gap-1 px-3.5 py-1.5 rounded-full text-[14px] transition-colors',
        selected ? selectedStyle : 'border border-border text-foreground',
        disabled ? 'opacity-60 cursor-not-allowed' : !selected && 'active:bg-muted/50',
        className,
      )}
    >
      {icon}
      {label}
    </button>
  )
}

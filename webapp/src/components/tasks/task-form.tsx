/**
 * TaskForm — Task 创建/编辑表单
 *
 * 功能：
 * - 选择项目（按钮组，单选）
 * - 输入标题
 * - 重复任务配置（创建/编辑模式均可编辑）
 */

import { Database } from 'lucide-react'
import { useEffect, useState } from 'react'
import { PageFooter } from '@/components/page-footer'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import {
  DEFAULT_RECURRING_STATE,
  type RecurringFormState,
  RecurringSettings,
  validateRecurringState,
} from '@/components/tasks/recurring-settings.js'
import { RepoButtonGroup } from '@/components/tasks/repo-button-group.js'
import { TitleField } from '@/components/tasks/title-field.js'
import { Button, Textarea } from '@/components/ui'
import { FormCard } from '@/components/ui/form-card.js'
import { draftToRrule, rruleToDraft } from '@/lib/rrule-draft'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { getClient } from '@/services/agent-client.js'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store.js'

interface TaskFormProps {
  /** 初始数据（编辑模式） */
  initialData?: {
    title: string
    description?: string
    repoId: string
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: string[]
  }
  /** 可选项目列表（由父组件根据清单过滤） */
  availableRepos: RepoConfig[]
  /** 可选 Agent 列表 */
  agents: AgentConfig[]
  /** 提交回调 */
  onSubmit: (data: {
    title: string
    description?: string
    repoId: string
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: string[]
  }) => Promise<void>
  /** 永久关闭回调（仅编辑模式且是重复任务时显示） */
  onPermanentClose?: () => Promise<void>
  /** 是否为编辑模式 */
  isEdit?: boolean
  /** 提交中 */
  submitting?: boolean
}

/** 从编辑模式的初始数据还原 RecurringFormState（正确反向解析 RRULE） */
function initStateFromData(data: NonNullable<TaskFormProps['initialData']>): RecurringFormState {
  if (!data.isRecurring) {
    return DEFAULT_RECURRING_STATE
  }
  const triggerMode: RecurringFormState['triggerMode'] = data.recurrenceRule
    ? 'scheduled'
    : 'manual'
  return {
    isRecurring: true,
    triggerMode,
    draft: rruleToDraft(data.recurrenceRule ?? null, data.dtstart ?? null),
    recurringAgentId: data.recurringAgentIds?.[0] ?? null,
  }
}

export function TaskForm({
  initialData,
  availableRepos,
  agents,
  onSubmit,
  onPermanentClose,
  isEdit = false,
  submitting = false,
}: TaskFormProps) {
  const [title, setTitle] = useState(initialData?.title ?? '')
  const [description, setDescription] = useState(initialData?.description ?? '')
  const [repoId, setRepoId] = useState(initialData?.repoId ?? '')
  const [recurringState, setRecurringState] = useState<RecurringFormState>(
    initialData ? initStateFromData(initialData) : DEFAULT_RECURRING_STATE,
  )
  const [closingPermanent, setClosingPermanent] = useState(false)
  const [dataSourcePickerOpen, setDataSourcePickerOpen] = useState(false)
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])

  // 只有一个 repo 时自动选中
  useEffect(() => {
    if (!isEdit && availableRepos.length === 1 && !repoId) {
      setRepoId(availableRepos[0].id)
    }
  }, [availableRepos, repoId, isEdit])

  // Fetch data sources for picker
  useEffect(() => {
    const client = getClient()
    if (!client) return
    client.dataSource
      .list()
      .then(setDataSources)
      .catch(() => {
        // Ignore errors
      })
  }, [])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && repoId && !recurringError

  const handlePermanentClose = async () => {
    if (!onPermanentClose || closingPermanent) return
    setClosingPermanent(true)
    try {
      await onPermanentClose()
    } catch (e) {
      console.error('[TaskForm] permanent close failed:', e)
    } finally {
      setClosingPermanent(false)
    }
  }

  const handleDataSourcePick = (item: PickerItem) => {
    const mention = `[@${item.label}](mention://data-source/${item.id})`
    setDescription((prev) => (prev ? `${prev} ${mention}` : mention))
  }

  const dataSourcePickerItems: PickerItem[] = dataSources.map((ds) => ({
    id: ds.id,
    label: ds.name,
    subtitle: ds.description || undefined,
  }))

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return

    const base = {
      title: title.trim(),
      description: description.trim() || undefined,
      repoId,
    }

    if (!recurringState.isRecurring) {
      await onSubmit({
        ...base,
        isRecurring: false,
      })
      return
    }

    if (recurringState.triggerMode === 'manual') {
      await onSubmit({
        ...base,
        isRecurring: true,
        recurrenceRule: null,
        dtstart: null,
        recurringAgentIds: recurringState.recurringAgentId ? [recurringState.recurringAgentId] : [],
      })
      return
    }

    // scheduled: draft → RRULE 字符串 + dtstart
    const { recurrenceRule, dtstart } = draftToRrule(recurringState.draft)
    await onSubmit({
      ...base,
      isRecurring: true,
      recurrenceRule,
      dtstart,
      recurringAgentIds: recurringState.recurringAgentId ? [recurringState.recurringAgentId] : [],
    })
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
      <div className="flex-1 overflow-auto">
        <FormCard className="mt-4">
          {/* 项目选择 */}
          <RepoButtonGroup
            repos={availableRepos}
            selectedId={repoId}
            onSelect={setRepoId}
            disabled={isEdit}
          />

          <div className="h-px bg-border mx-4" />

          {/* 标题 */}
          <TitleField value={title} onChange={setTitle} />

          <div className="h-px bg-border mx-4" />

          {/* 描述（可选） */}
          <div className="px-4 py-3.5">
            <div className="text-[13px] text-muted-foreground mb-1">描述（可选）</div>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="详细描述你的任务..."
              autoHeight
              rows={2}
              className="min-h-[60px] max-h-40 resize-none text-[15px] leading-[22px] w-full border-0 outline-none focus-visible:ring-0 focus-visible:ring-offset-0 bg-transparent placeholder:text-muted-foreground px-0 py-0"
            />
            <button
              type="button"
              onClick={() => setDataSourcePickerOpen(true)}
              className="inline-flex items-center gap-1.5 mt-2 px-3 py-1.5 rounded-full text-[13px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all"
            >
              <Database size={13} />
              引用数据源
            </button>
          </div>

          <div className="h-px bg-border mx-4" />

          {/* 重复设置（创建和编辑模式均可编辑） */}
          <RecurringSettings state={recurringState} onChange={setRecurringState} agents={agents} />
        </FormCard>
      </div>

      {/* 校验错误提示 */}
      {recurringError && (
        <div className="px-4 py-2">
          <p className="text-[13px] text-destructive text-center">{recurringError}</p>
        </div>
      )}

      {/* 底部提交按钮 */}
      <PageFooter className="bg-transparent border-0 pb-6">
        {/* 永久关闭按钮（仅编辑模式且是重复任务时显示） */}
        {isEdit && recurringState.isRecurring && onPermanentClose && (
          <div className="mb-3">
            <button
              type="button"
              onClick={handlePermanentClose}
              disabled={closingPermanent}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-[15px] font-medium bg-[#FEE2E2] text-[#DC2626] hover:bg-[#FECACA] active:scale-[0.98] transition-all disabled:opacity-50"
            >
              {closingPermanent ? '关闭中...' : '永久关闭'}
            </button>
          </div>
        )}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full active:scale-[0.98] transition-transform"
          disabled={!canSubmit || submitting}
        >
          {submitting ? '提交中...' : isEdit ? '保存' : '创建任务'}
        </Button>
      </PageFooter>

      {/* Data Source Picker */}
      <PickerModal
        visible={dataSourcePickerOpen}
        title="引用数据源"
        items={dataSourcePickerItems}
        onSelect={handleDataSourcePick}
        onClose={() => setDataSourcePickerOpen(false)}
        emptyText="暂无数据源"
      />
    </form>
  )
}

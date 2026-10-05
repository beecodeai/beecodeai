/**
 * TaskForm — Task 创建/编辑表单
 *
 * 功能：
 * - 选择项目（按钮组，单选）
 * - 输入标题
 * - 描述区（MentionEditor + 附件上传 + 凭证引用，复用 TaskMessageEditor）
 * - 重复任务配置（创建/编辑模式均可编辑）
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { PageFooter } from '@/components/page-footer'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import {
  DEFAULT_RECURRING_STATE,
  type RecurringFormState,
  RecurringSettings,
  validateRecurringState,
} from '@/components/tasks/recurring-settings.js'
import { RepoButtonGroup } from '@/components/tasks/repo-button-group.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import { TitleField } from '@/components/tasks/title-field.js'
import { Button } from '@/components/ui'
import { FormCard } from '@/components/ui/form-card.js'
import { draftToRrule, rruleToDraft } from '@/lib/rrule-draft'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

interface TaskFormProps {
  taskId?: number
  /** 初始数据（编辑模式） */
  initialData?: {
    title: string
    description?: string
    repoId: number
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
    agentIds?: number[]
    pausedAgentIds?: number[]
  }
  /** 平铺的代码库（由父组件根据清单类型收窄） */
  availableRepos: RepoConfig[]
  /** 全量代码库（「更多…」候选）；缺省时等同 availableRepos */
  allRepos?: RepoConfig[]
  /** 可选 Agent 列表 */
  agents: AgentConfig[]
  /** 提交回调 */
  onSubmit: (data: {
    title: string
    description?: string
    repoId: number
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
  }) => Promise<void>
  /** 永久关闭回调（仅编辑模式且是重复任务时显示） */
  onPermanentClose?: () => Promise<void>
  /** 是否为编辑模式 */
  isEdit?: boolean
  /** 提交中 */
  submitting?: boolean
  /** 描述锁定原因；非空时禁用描述编辑并展示原因 */
  descriptionLockReason?: string
  /** 代码库是否可选（编辑页「从未开始」时为 true）；默认 true */
  repoEditable?: boolean
  /** 代码库只读原因；非空时只读并展示原因 */
  repoLockReason?: string
  /** 代码库状态加载中；加载完成前不可选 */
  repoLoading?: boolean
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
  taskId,
  initialData,
  availableRepos,
  allRepos = availableRepos,
  agents,
  onSubmit,
  onPermanentClose,
  isEdit = false,
  submitting = false,
  descriptionLockReason,
  repoEditable = true,
  repoLockReason,
  repoLoading = false,
}: TaskFormProps) {
  const [title, setTitle] = useState(initialData?.title ?? '')
  const [description, setDescription] = useState(initialData?.description ?? '')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const [repoId, setRepoId] = useState<number | null>(initialData?.repoId ?? null)
  const [recurringState, setRecurringState] = useState<RecurringFormState>(
    initialData ? initStateFromData(initialData) : DEFAULT_RECURRING_STATE,
  )
  const [closingPermanent, setClosingPermanent] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const isUploadingRef = useRef(false)
  const submitInFlightRef = useRef(false)

  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  // 默认选中平铺列表的第一个（自定义清单的库 / 特殊清单的置顶库）
  useEffect(() => {
    if (!isEdit && availableRepos.length > 0 && repoId === null) {
      setRepoId(availableRepos[0].id)
    }
  }, [availableRepos, repoId, isEdit])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && repoId !== null && !recurringError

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit || isUploadingRef.current || submitInFlightRef.current) return
    submitInFlightRef.current = true
    try {
      // Build description with attachment markdown
      const attachmentMd = getAttachmentMarkdown(
        attachments
          .filter((att) => att.status === 'ready')
          .map((att) => ({
            contentRef: att.contentRef,
            name: att.name,
            previewUrl: att.previewData,
            type: att.type,
          })),
      )
      const fullDescription =
        [description.trim(), attachmentMd].filter(Boolean).join('\n\n') || undefined

      const base = {
        title: title.trim(),
        description: fullDescription,
        repoId: repoId!,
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
          recurringAgentIds: recurringState.recurringAgentId
            ? [recurringState.recurringAgentId]
            : [],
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
    } finally {
      submitInFlightRef.current = false
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
      <div className="flex-1 overflow-auto">
        <FormCard className="mt-4">
          {/* 代码库选择 */}
          <RepoButtonGroup
            repos={availableRepos}
            allRepos={allRepos}
            selectedId={repoId}
            onSelect={setRepoId}
            disabled={!repoEditable}
            {...(repoLockReason ? { disabledReason: repoLockReason } : {})}
            loading={repoLoading}
          />

          <div className="h-px bg-border mx-4" />

          {/* 标题 */}
          <TitleField value={title} onChange={setTitle} />

          <div className="h-px bg-border mx-4" />

          {/* 描述（可选） */}
          <div className="px-4 py-3.5">
            <div className="text-[13px] text-muted-foreground mb-1">描述（可选）</div>
            <TaskMessageEditor
              taskId={taskId}
              text={description}
              onTextChange={setDescription}
              placeholder="详细描述你的任务..."
              attachments={attachments}
              onAttachmentsChange={setAttachments}
              disabled={submitting || descriptionLockReason !== undefined}
              allowedCategories={['repo']}
              repoId={repoId ?? undefined}
              onUploadingChange={handleUploadingChange}
              blockOnFailedUpload
            />
            {descriptionLockReason && (
              <p className="mt-1.5 text-[12px] leading-5 text-amber-600">{descriptionLockReason}</p>
            )}
          </div>

          <div className="h-px bg-border mx-4" />

          {/* 重复设置（创建和编辑模式均可编辑） */}
          <RecurringSettings
            state={recurringState}
            onChange={setRecurringState}
            agents={agents}
            taskMemberAgentIds={[
              ...(initialData?.agentIds ?? []),
              ...(initialData?.pausedAgentIds ?? []),
              ...(initialData?.recurringAgentIds ?? []),
            ]}
            repoId={repoId}
          />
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
          disabled={!canSubmit || submitting || isUploading}
        >
          {submitting ? '提交中...' : isEdit ? '保存' : '创建任务'}
        </Button>
      </PageFooter>
    </form>
  )
}

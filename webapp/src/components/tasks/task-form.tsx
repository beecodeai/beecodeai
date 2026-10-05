/**
 * TaskForm — 任务创建表单
 *
 * 功能：
 * - 选择项目（平铺按钮组，单选）
 * - 输入标题
 * - 描述区（MentionEditor + 附件上传 + 凭证引用，复用 TaskMessageEditor）
 * - 重复任务配置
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
import { draftToRrule } from '@/lib/rrule-draft'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

interface TaskFormProps {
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
  /** 提交中 */
  submitting?: boolean
}

export function TaskForm({
  availableRepos,
  allRepos = availableRepos,
  agents,
  onSubmit,
  submitting = false,
}: TaskFormProps) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const [repoId, setRepoId] = useState<number | null>(null)
  const [recurringState, setRecurringState] = useState<RecurringFormState>(DEFAULT_RECURRING_STATE)
  const [isUploading, setIsUploading] = useState(false)
  const isUploadingRef = useRef(false)
  const submitInFlightRef = useRef(false)

  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  // 默认选中平铺列表的第一个（自定义清单的库 / 特殊清单的置顶库）
  useEffect(() => {
    if (availableRepos.length > 0 && repoId === null) {
      setRepoId(availableRepos[0].id)
    }
  }, [availableRepos, repoId])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && repoId !== null && !recurringError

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
        await onSubmit({ ...base, isRecurring: false })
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
          />

          <div className="h-px bg-border mx-4" />

          {/* 标题 */}
          <TitleField value={title} onChange={setTitle} />

          <div className="h-px bg-border mx-4" />

          {/* 描述（可选） */}
          <div className="px-4 py-3.5">
            <div className="text-[13px] text-muted-foreground mb-1">描述（可选）</div>
            <TaskMessageEditor
              text={description}
              onTextChange={setDescription}
              placeholder="详细描述你的任务..."
              attachments={attachments}
              onAttachmentsChange={setAttachments}
              disabled={submitting}
              allowedCategories={['repo']}
              repoId={repoId ?? undefined}
              onUploadingChange={handleUploadingChange}
              blockOnFailedUpload
            />
          </div>

          <div className="h-px bg-border mx-4" />

          {/* 重复设置 */}
          <RecurringSettings
            state={recurringState}
            onChange={setRecurringState}
            agents={agents}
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
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full active:scale-[0.98] transition-transform"
          disabled={!canSubmit || submitting || isUploading}
        >
          {submitting ? '提交中...' : '创建任务'}
        </Button>
      </PageFooter>
    </form>
  )
}

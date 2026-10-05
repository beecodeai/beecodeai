/**
 * TaskForm — 任务创建表单
 *
 * 功能：
 * - 选择项目（平铺按钮组，单选）
 * - 输入标题
 * - 描述区（MentionEditor + 附件上传 + 凭证引用，复用 TaskMessageEditor）
 * - 重复任务配置
 */

import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { PageFooter } from '@/components/page-footer'
import { PickerModal } from '@/components/picker-modal.js'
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
import { useCredentialCandidates } from '@/components/tasks/use-credential-candidates.js'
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
    /** 仅重复任务携带；普通任务不传，由服务端播种本库自动授权。 */
    credentialIds?: number[]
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
  const [credentialIds, setCredentialIds] = useState<number[]>([])
  const [credentialTouched, setCredentialTouched] = useState(false)
  const [credentialPickerOpen, setCredentialPickerOpen] = useState(false)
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

  const credentialCandidates = useCredentialCandidates(repoId, recurringState.isRecurring)
  const credentialAutoIds = credentialCandidates.autoIds
  // 重复任务打开时，默认选中本库「自动授权」集合；切换代码库时重置为新库的集合。
  useEffect(() => {
    if (!recurringState.isRecurring || !credentialCandidates.loaded) return
    setCredentialIds(credentialAutoIds)
    setCredentialTouched(false)
  }, [recurringState.isRecurring, credentialCandidates.loaded, credentialAutoIds])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && repoId !== null && !recurringError
  const credentialChips = credentialIds.map((id) => {
    const item = credentialCandidates.items.find((candidate) => candidate.id === id)
    return { id, label: item?.label ?? `#${id}`, tag: item?.tag ?? '' }
  })

  // 只有用户真的改过选择才显式传 credentialIds；未改则交给服务端按本库自动授权播种，
  // 避免候选未加载/失败时把空集当成“显式空集”。
  const explicitCredentialIds = credentialTouched ? { credentialIds } : {}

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
          ...explicitCredentialIds,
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
        ...explicitCredentialIds,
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

          {recurringState.isRecurring && (
            <>
              <div className="h-px bg-border mx-4" />
              <div className="px-4 py-3.5">
                <div className="mb-2 text-[13px] text-muted-foreground">任务凭证</div>
                {credentialChips.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-2">
                    {credentialChips.map((chip) => (
                      <span
                        key={chip.id}
                        className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-[13px] text-foreground"
                      >
                        <span className="max-w-[160px] truncate">{chip.label}</span>
                        {chip.tag && (
                          <span className="text-[11px] text-muted-foreground">{chip.tag}</span>
                        )}
                        <button
                          type="button"
                          aria-label={`移除 ${chip.label}`}
                          onClick={() => {
                            setCredentialIds((prev) => prev.filter((id) => id !== chip.id))
                            setCredentialTouched(true)
                          }}
                        >
                          <X size={13} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => setCredentialPickerOpen(true)}
                  className="flex h-9 w-full items-center justify-center rounded-lg border border-dashed border-border text-[14px] text-muted-foreground active:bg-muted/40"
                >
                  + 添加凭证
                </button>
                <p className="mt-2 text-[12px] text-muted-foreground">凭证随重复实例沿用。</p>
              </div>
            </>
          )}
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

      <PickerModal
        visible={credentialPickerOpen}
        title="选择任务凭证"
        mode="multi"
        items={credentialCandidates.items}
        selectedIds={credentialIds}
        onToggle={(item) => {
          if (typeof item.id !== 'number') return
          const id = item.id
          setCredentialIds((prev) =>
            prev.includes(id) ? prev.filter((row) => row !== id) : [...prev, id],
          )
          setCredentialTouched(true)
        }}
        onConfirm={() => setCredentialPickerOpen(false)}
        onClose={() => setCredentialPickerOpen(false)}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText="暂无可用凭证"
      />
    </form>
  )
}

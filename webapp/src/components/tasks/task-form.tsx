/**
 * TaskForm — 任务创建表单
 *
 * 功能：
 * - 先选团队（有首页上下文用当前团队，否则默认排序第一项），再选该团队的代码库；必须有库才能提交
 * - 输入标题
 * - 描述区（MentionEditor + 附件上传 + 凭证引用，复用 TaskMessageEditor）
 * - 重复任务配置
 */

import { X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { TeamButtonGroup } from '@/components/tasks/team-button-group.js'
import { TitleField } from '@/components/tasks/title-field.js'
import { useCredentialCandidates } from '@/components/tasks/use-credential-candidates.js'
import { Button } from '@/components/ui'
import { FormCard } from '@/components/ui/form-card.js'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts.js'
import { isRepoSelectable, sortReposByPinned } from '@/lib/repo-source.js'
import { draftToRrule } from '@/lib/rrule-draft'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import type { TeamConfig } from '@/services/team-store.js'

interface TaskFormProps {
  /** 全部可见代码库 */
  repos: RepoConfig[]
  teams: TeamConfig[]
  /** 首页当前团队；缺省时取未关闭任务数排序后的第一个 */
  defaultTeamId?: number
  /** 可选 Agent 列表 */
  agents: AgentConfig[]
  /** 提交回调 */
  onSubmit: (data: {
    teamId: number
    repoId: number
    title: string
    description?: string
    /** 仅重复任务携带；普通任务不传，由服务端播种团队自动授权。 */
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
  repos,
  teams,
  defaultTeamId,
  agents,
  onSubmit,
  submitting = false,
}: TaskFormProps) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const counts = useTeamOpenTaskCounts()
  const sortedTeams = useMemo(() => sortTeamsByOpenTaskCount(teams, counts), [teams, counts])
  const [teamId, setTeamId] = useState<number | null>(defaultTeamId ?? sortedTeams[0]?.id ?? null)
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

  // 团队默认：首页当前团队优先，否则排序第一项；团队列表异步到达时补上。
  useEffect(() => {
    if (teamId !== null) return
    const first = defaultTeamId ?? sortedTeams[0]?.id
    if (first !== undefined) setTeamId(first)
  }, [teamId, defaultTeamId, sortedTeams])

  const teamRepos = useMemo(
    () =>
      sortReposByPinned(repos.filter((repo) => repo.teamId === teamId && isRepoSelectable(repo))),
    [repos, teamId],
  )
  /** 团队里有库但全不可用（创建中 / 创建失败）：给出与「没有库」不同的空态。 */
  const noSelectableRepoText =
    repos.some((repo) => repo.teamId === teamId) && teamRepos.length === 0
      ? '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理'
      : undefined

  // 默认选第一个库；团队/库列表变化时，失效的选中回退到当前团队第一个库。
  useEffect(() => {
    if (teamId === null) return
    if (repoId !== null && teamRepos.some((repo) => repo.id === repoId)) return
    setRepoId(teamRepos[0]?.id ?? null)
  }, [teamId, teamRepos, repoId])

  const handleTeamChange = (nextTeamId: number) => {
    if (nextTeamId === teamId) return
    // 团队换了，旧库一定不再适用；清空后由默认逻辑选新团队第一个库。
    setRepoId(null)
    setTeamId(nextTeamId)
  }

  const selectedRepoId = repoId
  const credentialCandidates = useCredentialCandidates(teamId, recurringState.isRecurring)
  const credentialAutoIds = credentialCandidates.autoIds
  // 重复任务打开时，默认选中团队「自动授权」集合；切换团队时重置为新团队的集合。
  useEffect(() => {
    if (!recurringState.isRecurring || !credentialCandidates.loaded) return
    setCredentialIds(credentialAutoIds)
    setCredentialTouched(false)
  }, [recurringState.isRecurring, credentialCandidates.loaded, credentialAutoIds])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && teamId !== null && repoId !== null && !recurringError
  const credentialChips = credentialIds.map((id) => {
    const item = credentialCandidates.items.find((candidate) => candidate.id === id)
    return { id, label: item?.label ?? `#${id}`, tag: item?.tag ?? '' }
  })

  // 只有用户真的改过选择才显式传 credentialIds；未改则交给服务端按团队自动授权播种。
  const explicitCredentialIds = credentialTouched ? { credentialIds } : {}

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit || isUploadingRef.current || submitInFlightRef.current) return
    submitInFlightRef.current = true
    try {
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
        teamId: teamId as number,
        repoId: repoId as number,
        title: title.trim(),
        description: fullDescription,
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
          <TeamButtonGroup teams={teams} selectedId={teamId} onSelect={handleTeamChange} />

          <div className="h-px bg-border mx-4" />

          <RepoButtonGroup
            repos={teamRepos}
            allRepos={repos}
            emptyText={noSelectableRepoText}
            selectedId={selectedRepoId}
            onSelect={setRepoId}
          />

          <div className="h-px bg-border mx-4" />

          <TitleField value={title} onChange={setTitle} />

          <div className="h-px bg-border mx-4" />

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
              repoId={selectedRepoId ?? undefined}
              teamId={teamId ?? undefined}
              onUploadingChange={handleUploadingChange}
              blockOnFailedUpload
            />
          </div>

          <div className="h-px bg-border mx-4" />

          <RecurringSettings
            state={recurringState}
            onChange={setRecurringState}
            agents={agents}
            repoId={selectedRepoId}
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

      {recurringError && (
        <div className="px-4 py-2">
          <p className="text-[13px] text-destructive text-center">{recurringError}</p>
        </div>
      )}

      <PageFooter>
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full"
          disabled={!canSubmit || submitting || isUploading}
        >
          {submitting ? '创建中...' : '创建任务'}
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

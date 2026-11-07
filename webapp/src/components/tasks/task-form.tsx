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
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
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
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { FormCard } from '@/components/ui/form-card.js'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts.js'
import { isRepoArchived, isRepoSelectable, sortReposByPinned } from '@/lib/repo-source.js'
import { draftToRrule } from '@/lib/rrule-draft'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order.js'
import { useUnsavedChanges } from '@/navigation/unsaved-guard.js'
import type { AgentConfig } from '@/services/agent-store'
import {
  type CreateTaskDraftSnapshot,
  type CreateTaskDraftStore,
  clearCreateTaskDraft,
} from '@/services/create-task-draft-store.js'
import { useCredentialStore } from '@/services/credential-store'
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
  /** 草稿快照（创建页在 store 同步恢复后传入；不传视为空草稿） */
  initialDraft?: CreateTaskDraftSnapshot
  /** 草稿 store；不传（单测/独立使用）时不持久化 */
  draftStore?: CreateTaskDraftStore
  /** 确认离开后怎么走（通常是 navigate(-1)）；不传时由调用方处理 */
  onLeave?: () => void
  /** 弹层里「去凭证页新建」的跳转；不传（单测/独立使用）时不显示该入口 */
  onCreateCredential?: () => void
  /** 供页面返回按钮调用：有内容时弹「保留当前内容？」 */
  ref?: Ref<TaskFormHandle>
}

export interface TaskFormHandle {
  requestLeave: () => void
  /** 保存成功后离开：先撤掉守卫哨兵，再执行 go（通常是 replace 到任务页） */
  leaveAfterSave: (go: () => void) => void
}

export function TaskForm({
  repos,
  teams,
  defaultTeamId,
  agents,
  onSubmit,
  submitting = false,
  initialDraft,
  draftStore,
  onLeave,
  onCreateCredential,
  ref,
}: TaskFormProps) {
  const counts = useTeamOpenTaskCounts()
  const sortedTeams = useMemo(() => sortTeamsByOpenTaskCount(teams, counts), [teams, counts])
  const [title, setTitle] = useState(initialDraft?.title ?? '')
  const [description, setDescription] = useState(initialDraft?.description ?? '')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>(() =>
    (initialDraft?.attachments ?? []).map((att) => ({ ...att, previewData: '' })),
  )
  // 首屏生效的团队/库：恢复值可用就用，否则用默认；只在挂载时算一次
  const [initialSelection] = useState(() => {
    const savedTeamId = initialDraft?.teamId ?? null
    const restoredTeamVisible = savedTeamId != null && teams.some((team) => team.id === savedTeamId)
    const effectiveTeamId = restoredTeamVisible
      ? savedTeamId
      : (defaultTeamId ?? sortedTeams[0]?.id ?? null)
    const savedRepoId = initialDraft?.repoId ?? null
    const effectiveRepoId =
      savedRepoId != null &&
      repos.some(
        (repo) =>
          repo.id === savedRepoId && repo.teamId === effectiveTeamId && isRepoSelectable(repo),
      )
        ? savedRepoId
        : null
    return {
      teamId: effectiveTeamId,
      repoId: effectiveRepoId,
      restoredTeamVisible,
      savedTeamId,
      savedRepoId,
    }
  })
  const [teamId, setTeamId] = useState<number | null>(initialSelection.teamId)
  const [repoId, setRepoId] = useState<number | null>(initialSelection.repoId)
  // 草稿要记住的「最近一次有效选择」：显示值回退时不覆盖它
  const draftSelectionRef = useRef<{ teamId: number | null; repoId: number | null }>({
    teamId: initialSelection.restoredTeamVisible
      ? (initialSelection.savedTeamId ?? initialSelection.teamId)
      : initialSelection.teamId,
    repoId:
      initialSelection.restoredTeamVisible && initialSelection.savedRepoId != null
        ? initialSelection.savedRepoId
        : initialSelection.repoId,
  })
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
  /** 团队有未归档的库但全不可用（创建中 / 创建失败）：给出与「没有可用库」不同的空态。 */
  const noSelectableRepoText =
    repos.some((repo) => repo.teamId === teamId && !isRepoArchived(repo)) && teamRepos.length === 0
      ? '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理'
      : undefined

  // 默认选第一个库；团队/库列表变化时，失效的选中优先回到草稿里记住的库，其次第一个可用库。
  // 归档例外：草稿指向的库已归档时不自动换库，保持未选择让用户明确选，也不改写草稿。
  useEffect(() => {
    if (teamId === null) return
    const archived = (id: number | null) =>
      id !== null && repos.some((repo) => repo.id === id && repo.archivedAt != null)
    if (repoId !== null) {
      if (teamRepos.some((repo) => repo.id === repoId)) return
      // 已选中的库刚被归档：回到「未选择」，不静默换成别的库
      if (archived(repoId)) {
        setRepoId(null)
        return
      }
    }
    const preferred = draftSelectionRef.current.repoId
    if (archived(preferred)) return
    setRepoId(teamRepos.find((repo) => repo.id === preferred)?.id ?? teamRepos[0]?.id ?? null)
  }, [teamId, teamRepos, repoId, repos])

  const handleTeamChange = (nextTeamId: number) => {
    if (nextTeamId === teamId) return
    // 团队换了，旧库一定不再适用；记住的选择先清空，等新团队第一个库自动选中后再同步。
    draftSelectionRef.current = { teamId: nextTeamId, repoId: null }
    setRepoId(null)
    setTeamId(nextTeamId)
  }

  const handleRepoSelect = (nextRepoId: number) => {
    draftSelectionRef.current = { ...draftSelectionRef.current, teamId, repoId: nextRepoId }
    setRepoId(nextRepoId)
  }

  const hasContent = Boolean(title.trim() || description.trim() || attachments.length > 0)

  // 每次变化写一份最新整份快照；persist 在同一个 set 内同步写 localStorage。
  // 团队/库变化也要重写：草稿记住的是「最近一次有效选择」，显示值回退不覆盖。
  useEffect(() => {
    if (teamId !== null) draftSelectionRef.current.teamId = teamId
    if (repoId !== null) draftSelectionRef.current.repoId = repoId
    if (!draftStore || !hasContent) return
    draftStore.getState().setDraft({
      title,
      description,
      attachments: attachments
        .filter(
          (att): att is Extract<TaskDraftAttachment, { status: 'ready' }> => att.status === 'ready',
        )
        .map((att) => ({
          id: att.id,
          contentRef: att.contentRef,
          name: att.name,
          size: att.size,
          type: att.type,
          status: 'ready' as const,
        })),
      teamId: draftSelectionRef.current.teamId,
      repoId: draftSelectionRef.current.repoId,
    })
  }, [draftStore, hasContent, title, description, attachments, teamId, repoId])

  // 内容清空：草稿键一并删除
  useEffect(() => {
    if (!draftStore || hasContent) return
    clearCreateTaskDraft(draftStore)
  }, [draftStore, hasContent])

  // 返回提示：页面返回、Android 硬件返回/手势、浏览器后退、切 Tab 都走同一个守卫
  const { confirmOpen, confirmLeave, cancelLeave, requestLeave, leaveAfterSave } =
    useUnsavedChanges(hasContent, () => onLeave?.())
  useImperativeHandle(ref, () => ({ requestLeave, leaveAfterSave }), [requestLeave, leaveAfterSave])

  const discardAndLeave = () => {
    if (draftStore) clearCreateTaskDraft(draftStore)
    confirmLeave()
  }

  const selectedRepoId = repoId
  const credentialCandidates = useCredentialCandidates(teamId, recurringState.isRecurring)
  const credentialAutoIds = credentialCandidates.autoIds
  /**
   * 已播种过「自动授权」集合的团队；undefined 表示还没播种。
   *
   * 只在重复任务开启 / 切换团队时播种。凭证列表会被回前台、断线重连强制刷新，
   * 每次都用新数组重播，会把用户已改选或移除的凭证静默恢复成团队自动集合，
   * 提交时又因为「未改过」不带 credentialIds，服务端按自动授权重新播种。
   */
  const seededCredentialTeamRef = useRef<number | null | undefined>(undefined)
  useEffect(() => {
    if (!recurringState.isRecurring) {
      seededCredentialTeamRef.current = undefined
      return
    }
    if (!credentialCandidates.loaded) return
    if (seededCredentialTeamRef.current === teamId) return
    seededCredentialTeamRef.current = teamId
    setCredentialIds(credentialAutoIds)
    setCredentialTouched(false)
  }, [recurringState.isRecurring, credentialCandidates.loaded, credentialAutoIds, teamId])

  const recurringError = validateRecurringState(recurringState)
  const canSubmit = title.trim() && teamId !== null && repoId !== null && !recurringError
  const credentialChips = credentialIds.map((id) => {
    const item = credentialCandidates.items.find((candidate) => candidate.id === id)
    return { id, label: item?.label ?? `#${id}`, tag: item?.tag ?? '' }
  })

  // 已选的在弹层里置灰（不隐藏）；点一条即加入并关闭 —— 三处选择器统一「分组 + 搜索 + 单选」。
  const credentialPickerGroups = useMemo(
    () =>
      credentialCandidates.groups.map((group) => ({
        ...group,
        items: group.items.map((item) =>
          credentialIds.includes(Number(item.id))
            ? { ...item, disabled: true, disabledDescription: '已添加' }
            : item,
        ),
      })),
    [credentialCandidates.groups, credentialIds],
  )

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
            onSelect={handleRepoSelect}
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
        groups={credentialCandidates.error ? [] : credentialPickerGroups}
        loading={!credentialCandidates.loaded}
        onSelect={(item) => {
          if (typeof item.id !== 'number') return
          setCredentialIds((prev) => [...prev, item.id as number])
          setCredentialTouched(true)
          setCredentialPickerOpen(false)
        }}
        onClose={() => setCredentialPickerOpen(false)}
        searchable
        searchPlaceholder="搜索凭证"
        searchEmptyText="没有找到匹配的凭证"
        emptyText={credentialCandidates.error ? '凭证加载失败' : '暂无可用凭证'}
        emptyAction={
          credentialCandidates.error
            ? {
                label: '重试',
                onClick: () => void useCredentialStore.getState().refreshCredentials(),
              }
            : credentialPickerGroups.length === 0 && onCreateCredential
              ? { label: '去凭证页新建', onClick: onCreateCredential }
              : undefined
        }
      />

      <Drawer
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open) cancelLeave()
        }}
      >
        <DrawerContent overlayClassName="bg-black/35">
          <DrawerHeader className="px-5 pt-5 pb-4 text-left">
            <DrawerTitle>保留当前内容？</DrawerTitle>
            <DrawerDescription className="mt-1.5 leading-5">
              下次进入创建任务页会自动恢复
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter className="px-5 pb-5 pt-0">
            <Button variant="primary" size="lg" className="w-full" onClick={confirmLeave}>
              保留
            </Button>
            <Button
              variant="outline"
              size="lg"
              className="w-full border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={discardAndLeave}
            >
              不保留
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </form>
  )
}

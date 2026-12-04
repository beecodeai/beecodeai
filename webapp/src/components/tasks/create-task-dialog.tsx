/**
 * 创建任务层：手机底部抽屉 / 桌面全屏对话框，盖在当前界面之上。
 *
 * 只写要做什么；团队 / 代码库按当前上下文带出，标题从正文提取，全文是描述。
 * 重复任务在同一层里设置；@ 成员即分配，@ 凭证即授权（人类作者）。
 */
import {
  AlertCircle,
  AtSign,
  ChevronDown,
  ChevronRight,
  Loader2,
  Repeat,
  Send,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useStore } from 'zustand'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { RepoPicker } from '@/components/repo-picker'
import { RepoTypeIcon } from '@/components/repo-type-icon'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import {
  DEFAULT_RECURRING_STATE,
  type RecurringFormState,
} from '@/components/tasks/recurring-settings'
import { RepeatSheet } from '@/components/tasks/repeat-sheet'
import { RepoButtonGroup } from '@/components/tasks/repo-button-group'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet'
import {
  clearUploadCache,
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor'
import { TeamButtonGroup } from '@/components/tasks/team-button-group'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { useIsDesktop } from '@/hooks/use-media-query'
import { useTeamOpenTaskCounts } from '@/hooks/use-team-open-task-counts'
import { splitTaskInput } from '@/lib/markdown-plain-text'
import { isRepoSelectable, sortReposByPinned } from '@/lib/repo-source'
import { draftToRrule, draftToSummary } from '@/lib/rrule-draft'
import { errorText } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task'
import {
  agentChangesEqual,
  mergeMentionedAgentChanges,
  pruneOrphanRoleChanges,
  sameAgentIds,
  toggleMentionedAgentRole,
} from '@/lib/task-agent-changes'
import { sortTeamsByOpenTaskCount } from '@/lib/team-order'
import { deviceTimeZone } from '@/lib/timezone'
import { getAccountScope } from '@/services/account-scope'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import {
  type CreateTaskDraftSnapshot,
  clearCreateTaskDraft,
  draftHasContent,
  getCreateTaskDraftStore,
} from '@/services/create-task-draft-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import type { TaskDraftAttachment } from '@/services/task-draft-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

export function CreateTaskDialog() {
  const open = useCreateTaskStore((state) => state.open)
  const closeCreateTask = useCreateTaskStore((state) => state.closeCreateTask)
  const navigate = useNavigate()
  const location = useLocation()
  const isDesktop = useIsDesktop()
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id ?? null
  const draftStore = useMemo(
    () =>
      currentUserId === null
        ? getCreateTaskDraftStore('anonymous')
        : getCreateTaskDraftStore(getAccountScope(currentUserId)),
    [currentUserId],
  )
  const savedDraft = useStore(draftStore, (state) => state)
  const { teams, fetchTeams, activeTeamId } = useTeamStore()
  const { repos, fetchRepos, loading: reposLoading } = useRepoStore()
  const { agents, fetchAgents } = useAgentStore()
  const { users } = useUserStore()
  const counts = useTeamOpenTaskCounts()
  const sortedTeams = useMemo(() => sortTeamsByOpenTaskCount(teams, counts), [teams, counts])

  const [hydrated, setHydrated] = useState(false)
  const [text, setText] = useState('')
  const [teamId, setTeamId] = useState<number | null>(null)
  const [repoId, setRepoId] = useState<number | null>(null)
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const [recurring, setRecurring] = useState<RecurringFormState>(DEFAULT_RECURRING_STATE)
  const [agentChanges, setAgentChanges] = useState<TaskAgentChange[]>([])
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [memberOpen, setMemberOpen] = useState(false)
  // 成员弹层里的「设为执行者/审查者」只对正文已 @ 的智能体开放，和任务评论一致。
  const [mentionedAgentIds, setMentionedAgentIds] = useState<number[]>([])
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const editorRef = useRef<TaskMessageEditorRef>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    const syncMentioned = () => {
      const next = editorRef.current?.getMentionedAgentIds() ?? []
      setMentionedAgentIds((prev) => (sameAgentIds(prev, next) ? prev : next))
    }
    syncMentioned()
    const timer = window.setInterval(syncMentioned, 400)
    return () => window.clearInterval(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    void fetchTeams()
    void fetchRepos()
    void fetchAgents()
  }, [open, fetchTeams, fetchRepos, fetchAgents])

  // 打开时恢复草稿；只在 open 变 true 时跑一次，避免把异步加载出来的库写回草稿。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在打开时恢复一次
  useEffect(() => {
    if (!open) {
      setHydrated(false)
      return
    }
    // 落点只在草稿有内容时跟着恢复：只换了团队 / 库就关闭，不把这个选择带进下一次。
    const restoreLanding = draftHasContent(savedDraft)
    setText(savedDraft.description)
    setTeamId(restoreLanding ? savedDraft.teamId : null)
    setRepoId(restoreLanding ? savedDraft.repoId : null)
    setAttachments(savedDraft.attachments.map((att) => ({ ...att, previewData: '' })))
    setRecurring(savedDraft.recurring)
    setAgentChanges(savedDraft.agentChanges)
    setHydrated(true)
    // 只在打开时恢复一次；后续变化由自动保存写回。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const allSelectableRepos = useMemo(
    () => sortReposByPinned(repos.filter(isRepoSelectable)),
    [repos],
  )
  const teamRepos = useMemo(
    () =>
      sortReposByPinned(repos.filter((item) => item.teamId === teamId && isRepoSelectable(item))),
    [repos, teamId],
  )

  useEffect(() => {
    if (!open || teamId !== null) return
    const first = teams.find((team) => team.id === activeTeamId)?.id ?? sortedTeams[0]?.id
    if (first !== undefined) setTeamId(first)
  }, [open, teamId, teams, sortedTeams, activeTeamId])

  useEffect(() => {
    if (!open || repoId !== null) return
    const first =
      allSelectableRepos.find((repo) => repo.teamId === teamId)?.id ?? allSelectableRepos[0]?.id
    if (first !== undefined) setRepoId(first)
  }, [open, repoId, teamId, allSelectableRepos])

  // 恢复的落点可能已经不可用（团队删了、库归档 / 删除 / 移团队）：不把它恢复成一个选不了的落点，
  // 清空后由上面两段推导回当前团队的默认。
  useEffect(() => {
    if (!open || teamId === null || teams.length === 0) return
    if (!teams.some((team) => team.id === teamId)) setTeamId(null)
  }, [open, teamId, teams])

  useEffect(() => {
    if (!open || repoId === null || reposLoading || repos.length === 0) return
    const target = repos.find((item) => item.id === repoId)
    if (!target || !isRepoSelectable(target) || target.teamId !== teamId) {
      setRepoId(null)
    }
  }, [open, repoId, repos, reposLoading, teamId])

  const draftSnapshot = useMemo<CreateTaskDraftSnapshot>(
    () => ({
      description: text,
      teamId,
      repoId,
      attachments: attachments
        .filter((att) => att.status === 'ready')
        .map((att) => ({
          id: att.id,
          contentRef: att.contentRef,
          name: att.name,
          size: att.size,
          type: att.type,
          status: 'ready' as const,
        })),
      recurring,
      agentChanges,
    }),
    [text, teamId, repoId, attachments, recurring, agentChanges],
  )

  // 自动保存草稿：任何变化都写回（防抖）。
  useEffect(() => {
    if (!open || !hydrated) return
    const timer = window.setTimeout(() => draftStore.getState().setDraft(draftSnapshot), 200)
    return () => window.clearTimeout(timer)
  }, [open, hydrated, draftStore, draftSnapshot])

  // 关闭前同步落盘：防抖计时器可能还没跑就被关掉，最后一段输入 / 附件不能丢。
  const saveDraftNow = () => {
    if (!hydrated) return
    draftStore.getState().setDraft(draftSnapshot)
  }

  // 桌面：打开时记住原焦点、焦点进输入区；关闭回原元素。
  useEffect(() => {
    if (!open || !isDesktop) return
    restoreFocusRef.current = document.activeElement as HTMLElement | null
    const timer = window.setTimeout(() => editorRef.current?.focus(), 120)
    return () => {
      window.clearTimeout(timer)
      restoreFocusRef.current?.focus?.()
    }
  }, [open, isDesktop])

  const hasContent = draftHasContent({ description: text, attachments, agentChanges, recurring })

  const requestClose = () => {
    saveDraftNow()
    if (!hasContent) {
      closeCreateTask()
      return
    }
    setCloseConfirmOpen(true)
  }

  const closeWithDraft = (keep: boolean) => {
    setCloseConfirmOpen(false)
    if (keep) {
      saveDraftNow()
    } else {
      clearCreateTaskDraft(draftStore)
      clearUploadCache(`create:${currentUserId ?? 'anon'}`)
      setText('')
      setAttachments([])
      setAgentChanges([])
      setRecurring(DEFAULT_RECURRING_STATE)
    }
    closeCreateTask()
  }

  useEffect(() => {
    if (!open || !isDesktop) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (scheduleOpen || memberOpen || repoPickerOpen || closeConfirmOpen) return
      requestClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const repo = repos.find((item) => item.id === repoId)
  const repoLabel = useMemo(() => {
    if (!repo) return '选择代码库'
    const duplicated = repos.some(
      (item) => item.id !== repo.id && item.name === repo.name && item.teamId !== repo.teamId,
    )
    const teamName = teams.find((team) => team.id === repo.teamId)?.name ?? ''
    return duplicated && teamName ? `${repo.name}（${teamName}）` : repo.name
  }, [repo, repos, teams])

  const loading = reposLoading && allSelectableRepos.length === 0
  const noRepo = !loading && allSelectableRepos.length === 0
  const title = splitTaskInput(text).title
  const canSend =
    Boolean(title) && repoId !== null && !loading && !noRepo && !uploading && !submitting

  const scheduleLabel = !recurring.isRecurring
    ? '重复'
    : recurring.triggerMode === 'manual'
      ? '手动触发'
      : '定时触发'

  const insertAgent = (agentId: number) => {
    const agent = agents.find((item) => item.id === agentId)
    editorRef.current?.insertMention(agentId, agent?.name ?? '智能体')
  }

  const send = async () => {
    if (!canSend || repoId === null) return
    const client = getClient()
    if (!client) return
    const mentioned = editorRef.current?.getMentionedAgentIds() ?? []
    const merged = mergeMentionedAgentChanges(mentioned, agentChanges)
    if (recurring.isRecurring && merged.length === 0) {
      toast.error('重复任务需要选择默认智能体')
      return
    }
    // 附件是上传后的引用，进正文才算真的交付：和任务详情编辑页同一套拼接。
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
    const description = [text.trim(), attachmentMd].filter(Boolean).join('\n\n')
    const base = {
      teamId: teamId ?? undefined,
      repoId,
      title: title as string,
      description,
      agentChanges: merged.length > 0 ? merged : undefined,
    }
    let params: Parameters<typeof client.task.create>[0]
    if (!recurring.isRecurring) {
      params = { ...base, isRecurring: false }
    } else if (recurring.triggerMode === 'manual') {
      params = { ...base, isRecurring: true, recurrenceRule: null, dtstart: null }
    } else {
      // 新任务的时区只有客户端知道：用当前设备时区，规则里的时间就是用户看到的时间。
      const timezone = deviceTimeZone()
      const { recurrenceRule, dtstart } = draftToRrule(recurring.draft, timezone)
      params = { ...base, isRecurring: true, recurrenceRule, dtstart, timezone }
    }
    setSubmitting(true)
    try {
      const task = await client.task.create(params)
      clearCreateTaskDraft(draftStore)
      clearUploadCache(`create:${currentUserId ?? 'anon'}`)
      closeCreateTask()
      void useTaskStore.getState().refreshTaskLists()
      // 背景是任务详情就留在原任务；背景是列表 / 其它页面就打开新任务。
      const onTaskDetail = /^\/home\/tasks\/\d+/.test(location.pathname)
      if (!onTaskDetail) navigate(`/home/tasks/${task.id}`)
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSubmitting(false)
    }
  }

  const notice = noRepo ? (
    <div className="flex items-center gap-1.5 px-4 pb-1 text-[13px] leading-5 text-amber-700">
      <AlertCircle size={14} className="shrink-0" />
      <span>先在代码库页添加或恢复一个代码库，再回来创建任务。</span>
    </div>
  ) : null

  const contextRow = (
    <div className="mx-4 flex h-11 items-center gap-1 border-b border-[#F0F1F3]">
      <button
        type="button"
        onClick={() => {
          if (noRepo) {
            closeCreateTask()
            navigate('/home/repos')
            return
          }
          setRepoPickerOpen(true)
        }}
        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg text-left transition-opacity hover:opacity-70 active:opacity-60"
      >
        {loading ? (
          <Loader2 size={17} className="shrink-0 animate-spin text-[#5f6770]" />
        ) : noRepo ? (
          <AlertCircle size={17} className="shrink-0 text-[#B26A00]" />
        ) : (
          <span className="shrink-0 leading-none" style={{ color: '#5f6770' }}>
            <RepoTypeIcon type={repo?.repoType ?? 'git'} size={17} />
          </span>
        )}
        <span
          className={`truncate text-[15px] ${noRepo || loading ? 'text-[#8A9199]' : 'text-[#333]'}`}
        >
          {loading ? '加载中…' : noRepo ? '还没有代码库' : repoLabel}
        </span>
        <ChevronDown size={16} className="shrink-0 text-[#9aa0a6]" />
      </button>
      <button
        type="button"
        onClick={() => setScheduleOpen(true)}
        className={
          recurring.isRecurring
            ? 'inline-flex h-7 max-w-[50%] shrink-0 items-center gap-1.5 rounded-full bg-[#EAF3FE] px-2.5 text-[14px] font-medium text-[#1976D2] transition-colors'
            : 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[14px] font-medium text-[#5f6770] transition-colors active:bg-[#F5F5F5]'
        }
      >
        <Repeat size={15} className="shrink-0" />
        <span className="truncate">{scheduleLabel}</span>
      </button>
    </div>
  )

  const desktopContext = (
    <div className="shrink-0 border-b border-[#F0F1F3]">
      <TeamButtonGroup
        teams={teams}
        selectedId={teamId}
        onSelect={(id) => {
          setTeamId(id)
          setRepoId(null)
        }}
      />
      <div className="h-px bg-[#F0F1F3]" />
      <RepoButtonGroup
        repos={teamRepos}
        allRepos={allSelectableRepos}
        selectedId={repoId}
        onSelect={setRepoId}
        emptyText="这个团队没有可用的代码库。先在代码库页添加或恢复，再回来创建任务。"
      />
      <div className="h-px bg-[#F0F1F3]" />
      <button
        type="button"
        onClick={() => setScheduleOpen(true)}
        className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[#FAFAFA] active:bg-[#F5F5F5]"
      >
        <span className="shrink-0 text-[15px] text-[#344054]">重复设置</span>
        <span className="ml-auto flex min-w-0 items-center gap-1">
          <span className="truncate text-[15px] text-[#344054]">
            {!recurring.isRecurring
              ? '不重复'
              : recurring.triggerMode === 'manual'
                ? '手动触发'
                : draftToSummary(recurring.draft)}
          </span>
          <ChevronRight size={16} className="shrink-0 text-[#9aa0a6]" />
        </span>
      </button>
    </div>
  )

  const composer = (
    <div className={`flex min-h-0 flex-1 flex-col bg-white${isDesktop ? ' pb-3' : ''}`}>
      <div
        className={
          isDesktop
            ? 'flex items-center gap-2 px-4 pb-2 pt-4'
            : 'flex items-center gap-2 px-2 pb-1 pt-3'
        }
      >
        <h1
          className={
            isDesktop
              ? 'text-[17px] font-semibold text-[#333]'
              : 'flex-1 text-center text-[17px] font-semibold text-[#333]'
          }
        >
          创建任务
        </h1>
        {isDesktop && (
          <>
            <span className="flex-1" />
            <button
              type="button"
              onClick={requestClose}
              aria-label="关闭"
              className="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X size={18} />
            </button>
          </>
        )}
      </div>

      {isDesktop ? desktopContext : contextRow}

      <div
        className={
          isDesktop
            ? 'flex min-h-0 flex-1 flex-col px-4 pt-3'
            : 'px-4 pt-3 [&_.mention-editor-content]:min-h-[96px] [&_.mention-editor-content]:max-h-[30vh]'
        }
      >
        <TaskMessageEditor
          ref={editorRef}
          text={text}
          onTextChange={(value) => {
            setText(value)
            // 正文删掉 @ 之后，针对这个人的角色指令一起收回（与任务评论同一套语义）。
            const mentioned = editorRef.current?.getMentionedAgentIds() ?? []
            setMentionedAgentIds((prev) => (sameAgentIds(prev, mentioned) ? prev : mentioned))
            setAgentChanges((prev) => pruneOrphanRoleChanges(prev, mentioned, []))
          }}
          placeholder="输入任务描述"
          attachments={attachments}
          onAttachmentsChange={setAttachments}
          allowedCategories={['agent', 'credential', 'repo', 'user']}
          repoId={repoId ?? undefined}
          teamId={teamId ?? undefined}
          onTriggerMention={() => setMemberOpen(true)}
          onUploadingChange={setUploading}
          blockOnFailedUpload
          fillHeight={isDesktop}
          persistUploads
          uploadCacheKey={`create:${currentUserId ?? 'anon'}`}
          onUploaded={(attachment) => {
            if (attachment.status !== 'ready') return
            const snapshot = draftStore.getState()
            const ready = {
              id: attachment.id,
              contentRef: attachment.contentRef,
              name: attachment.name,
              size: attachment.size,
              type: attachment.type,
              status: 'ready' as const,
            }
            draftStore.getState().setDraft({
              ...snapshot,
              attachments: [...snapshot.attachments.filter((item) => item.id !== ready.id), ready],
            })
          }}
          belowAttachments={
            agentChanges.length > 0 ? (
              <div className="flex items-center gap-2 overflow-x-auto pt-2">
                {agentChanges.map((change) => {
                  if (change.action !== 'assign_role') return null
                  const name = agents.find((item) => item.id === change.toAgentId)?.name ?? '智能体'
                  const label = `${name} 设为${change.role === 'executor' ? '执行者' : '审查者'}`
                  return (
                    <div
                      key={`${change.action}-${change.role}-${change.toAgentId}`}
                      className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F5] py-1 pl-2.5 pr-1 text-[13px] font-medium text-[#333]"
                    >
                      <span className="whitespace-nowrap">{label}</span>
                      <button
                        type="button"
                        aria-label={`移除待发送操作：${label}`}
                        onClick={() =>
                          setAgentChanges((prev) =>
                            prev.filter((item) => JSON.stringify(item) !== JSON.stringify(change)),
                          )
                        }
                        className="flex h-5 w-5 items-center justify-center rounded-full bg-[#E5E5E5] text-[#666]"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : undefined
          }
          onSubmitShortcut={() => void send()}
          aboveToolbar={notice}
          leadingActions={
            <button
              type="button"
              onClick={() => setMemberOpen(true)}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[#999] transition-all hover:bg-[#F5F5F5] hover:text-[#333] active:scale-95"
              title="添加成员"
              aria-label="添加成员"
            >
              <AtSign size={20} />
            </button>
          }
        >
          {isDesktop ? (
            <Button
              variant={canSend ? 'primary' : 'secondary'}
              size="lg"
              className="shrink-0 gap-1.5 rounded-full px-5"
              disabled={!canSend}
              onClick={() => void send()}
              title="创建（Ctrl/⌘Enter）"
              aria-label="创建（Ctrl/⌘Enter）"
            >
              <Send size={16} />
              创建
            </Button>
          ) : (
            <Button
              variant={canSend ? 'primary' : 'secondary'}
              size="icon"
              className="h-10 w-10 shrink-0 rounded-full"
              disabled={!canSend}
              onClick={() => void send()}
              title="发送（Ctrl/⌘Enter）"
              aria-label="发送（Ctrl/⌘Enter）"
            >
              <Send size={16} />
            </Button>
          )}
        </TaskMessageEditor>
      </div>
    </div>
  )

  return (
    <>
      {open && isDesktop && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-6">
          <div className="flex h-full max-h-[860px] w-full max-w-[960px] min-h-0 flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
            {composer}
          </div>
        </div>
      )}
      {open && !isDesktop && (
        <Modal
          open
          onOpenChange={(next) => !next && requestClose()}
          variant="content"
          title="创建任务"
          titleHidden
          bodyClassName="px-0 py-0"
          fitContent
          repositionInputs={false}
        >
          {composer}
        </Modal>
      )}

      <RepoPicker
        visible={repoPickerOpen}
        title="选择代码库"
        groupByTeam
        teamId={teamId}
        repos={allSelectableRepos}
        disabledId={repoId}
        showCurrent
        currentFirst
        emptyText="还没有代码库"
        onSelect={(id) => {
          const next = repos.find((item) => item.id === id)
          if (next) setTeamId(next.teamId)
          setRepoId(id)
          setRepoPickerOpen(false)
        }}
        onClose={() => setRepoPickerOpen(false)}
      />

      <RepeatSheet
        open={scheduleOpen}
        onClose={() => setScheduleOpen(false)}
        state={recurring}
        onConfirm={setRecurring}
      />

      <TaskAgentSheet
        open={memberOpen}
        task={{
          id: 0,
          status: 'open',
          agentIds: [],
          pausedAgentIds: [],
          executorAgentId: null,
          reviewerAgentId: null,
        }}
        agents={agents}
        humans={users}
        currentUserId={currentUserId ?? undefined}
        ownerUserId={null}
        createdByUserId={currentUserId}
        pendingChanges={agentChanges}
        mentionedAgentIds={mentionedAgentIds}
        onClose={() => setMemberOpen(false)}
        onMention={(agentId) => insertAgent(agentId)}
        onMentionUser={(userId) => {
          editorRef.current?.insertUserMention(
            userId,
            users.find((user) => user.id === userId)?.displayName ?? '用户',
          )
        }}
        onToggleChange={(change) =>
          setAgentChanges((prev) =>
            prev.some((item) => agentChangesEqual(item, change))
              ? prev.filter((item) => !agentChangesEqual(item, change))
              : [...prev, change],
          )
        }
        onToggleMentionedRole={(agentId, role) =>
          setAgentChanges((prev) => toggleMentionedAgentRole(prev, agentId, role))
        }
      />

      <Modal
        open={closeConfirmOpen}
        onOpenChange={(next) => {
          if (!next) setCloseConfirmOpen(false)
        }}
        variant="confirm"
        forceDialog
        title="保留当前内容？"
        description="保留后，下次点「+」会自动恢复输入内容和附件；正在上传的附件会在后台继续，回来后能看到结果。"
        footer={
          <>
            <Button variant="primary" size="lg" onClick={() => closeWithDraft(true)}>
              保留草稿
            </Button>
            <Button variant="destructive" size="lg" onClick={() => closeWithDraft(false)}>
              不保留
            </Button>
          </>
        }
      />
    </>
  )
}

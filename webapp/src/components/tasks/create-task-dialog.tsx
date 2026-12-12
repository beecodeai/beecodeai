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
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { RepoPicker } from '@/components/repo-picker'
import { RepoTypeIcon } from '@/components/repo-type-icon'
import { ImageAnnotation } from '@/components/tasks/image-annotation'
import { ImageAnnotationActions } from '@/components/tasks/image-annotation-actions'
import { clearInlineGroup } from '@/components/tasks/inline-attachment-upload-store'
import {
  DEFAULT_RECURRING_STATE,
  type RecurringFormState,
} from '@/components/tasks/recurring-settings'
import { RepeatSheet } from '@/components/tasks/repeat-sheet'
import { RepoButtonGroup } from '@/components/tasks/repo-button-group'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor'
import { TeamButtonGroup } from '@/components/tasks/team-button-group'
import { useImageAnnotation } from '@/components/tasks/use-image-annotation'
import { Button } from '@/components/ui'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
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
import { requireDeviceTimeZone } from '@/lib/timezone'
import { getAccountScope } from '@/services/account-scope'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import {
  type CreateTaskDraftSnapshot,
  clearCreateTaskDraft,
  draftHasContent,
  getCreateTaskDraftStore,
} from '@/services/create-task-draft-store'
import { type CreateTaskPrefill, useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'
import { hasVisibleDialog } from '@/utils/visible-dialog'

/**
 * 这次没上传的大文件提示：一个点名，多个只给数量，不堆一长串文件名。
 * 出口是建好任务、分配执行者后回任务里上传——不把用户引回分享面板。
 */
function skippedFilesHint(names: string[]): string {
  const label = names.length === 1 ? `「${names[0]}」` : `${names.length} 个文件`
  return `${label}超过 10 MiB，这次先不上传；建好任务、分配执行者后，在任务里上传。`
}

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
  const [recurring, setRecurring] = useState<RecurringFormState>(DEFAULT_RECURRING_STATE)
  const [agentChanges, setAgentChanges] = useState<TaskAgentChange[]>([])
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [memberOpen, setMemberOpen] = useState(false)
  // 成员弹层里的「设为执行者/审查者」只对正文已 @ 的智能体开放，和任务评论一致。
  const [mentionedAgentIds, setMentionedAgentIds] = useState<number[]>([])
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // 附件预览：叠在创建层之上的整屏预览，栈顶是当前看的那一层；正文里再点开附件就往下压一层。
  const [previewTargets, setPreviewTargets] = useState<AttachmentPreviewTarget[]>([])
  const previewTarget = previewTargets.at(-1) ?? null
  const previewOpenRef = useRef(false)
  const pushPreviewTarget = (target: AttachmentPreviewTarget) =>
    setPreviewTargets((prev) => [...prev, target])
  const popPreviewTarget = () => setPreviewTargets((prev) => prev.slice(0, -1))
  const editorRef = useRef<TaskMessageEditorRef>(null)
  // 描述里的图片标注：状态机与任务评论共用，这里只负责整屏标注页外壳。
  const annotation = useImageAnnotation(editorRef)
  // 全部预览层关掉后回到输入区继续写（与创建层其他子弹层一致）。
  useEffect(() => {
    const wasOpen = previewOpenRef.current
    previewOpenRef.current = previewTargets.length > 0
    if (!open || !wasOpen || previewTargets.length > 0) return
    const timer = window.setTimeout(() => editorRef.current?.focus(), 150)
    return () => window.clearTimeout(timer)
  }, [open, previewTargets.length])
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  /** 分享预填：正文与文件只消费一次，创建成功后回调给分享面板。 */
  const prefillRef = useRef<CreateTaskPrefill | null>(null)
  const pendingPrefillFilesRef = useRef<File[]>([])
  const [skippedFileNames, setSkippedFileNames] = useState<string[]>([])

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

  // 草稿里已有的 @ 必须在打开时就同步进来：上面那个 effect 只在 open 变化时跑一次，
  // 那一刻编辑器还没拿到草稿正文，@ 提醒态会在带 @ 的草稿上误亮，直到用户再输入。
  // biome-ignore lint/correctness/useExhaustiveDependencies: text 是触发条件：草稿正文到位后要重新同步 @ 提醒态
  useEffect(() => {
    if (!open || !hydrated) return
    const next = editorRef.current?.getMentionedAgentIds() ?? []
    setMentionedAgentIds((prev) => (sameAgentIds(prev, next) ? prev : next))
  }, [open, hydrated, text])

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
      // 关闭后丢掉这次分享的预填回调：下次正常打开创建层不能再触发旧分享的清理。
      prefillRef.current = null
      pendingPrefillFilesRef.current = []
      // 关闭层时预览栈一起清掉，下次打开不会带着上一次的预览。
      setPreviewTargets([])
      return
    }
    // 落点只在草稿有内容时跟着恢复：只换了团队 / 库就关闭，不把这个选择带进下一次。
    const restoreLanding = draftHasContent(savedDraft)
    // 分享预填：追加在已有草稿后面，不清空、不覆盖用户没写完的草稿。
    // 追加必须幂等：effect 可能跑第二遍（StrictMode、或草稿已写回带预填的正文），
    // 这时草稿里已经包含这段分享，再拼一次就会出现两遍同样的内容。
    const prefill = prefillRef.current ?? useCreateTaskStore.getState().consumePrefill()
    const draftText = savedDraft.description
    const shared =
      prefill?.text && !draftText.includes(prefill.text)
        ? [draftText, prefill.text].filter(Boolean).join('\n\n')
        : draftText
    prefillRef.current = prefill
    setSkippedFileNames(prefill?.skippedFileNames ?? [])
    pendingPrefillFilesRef.current = prefill?.files ?? []
    setText(shared)
    setTeamId(restoreLanding ? savedDraft.teamId : null)
    setRepoId(restoreLanding ? savedDraft.repoId : null)
    setRecurring(savedDraft.recurring)
    setAgentChanges(savedDraft.agentChanges)
    setHydrated(true)
    // 只在打开时恢复一次；后续变化由自动保存写回。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 草稿正文落进编辑器后再附分享的文件，避免正文同步把附件节点冲掉。
  useEffect(() => {
    if (!open || !hydrated) return
    const files = pendingPrefillFilesRef.current
    if (files.length === 0) return
    pendingPrefillFilesRef.current = []
    void editorRef.current?.attachSharedFiles(files)
  }, [open, hydrated])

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
    // 只从当前团队的库里挑默认值。以前会回落到 allSelectableRepos[0]（可能是别的团队的库），
    // 下面那段校验又因为「库不属于当前团队」把 repoId 清回 null，两者互相触发 → #185。
    // 当前团队没有库时保持 null，由空态引导用户去代码库页，不跨团队预选。
    const first = teamRepos[0]?.id
    if (first !== undefined) setRepoId(first)
  }, [open, repoId, teamRepos])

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
      recurring,
      agentChanges,
    }),
    [text, teamId, repoId, recurring, agentChanges],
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

  // 打开时焦点进输入区：创建是一次写作，手机也把焦点交给编辑器（键盘随焦点弹出）。
  // 有草稿时光标落在末尾；否则会落在开头，接着输入反而插到最前面。
  // 浮层已经打开时不再抢焦点：Radix 会把这次焦点移动当成 focus outside，
  // 刚点开的团队 / 代码库选择器会被立刻关掉（桌面浮层与手机选择器面板各有一个标记）。
  useEffect(() => {
    if (!open) return
    if (isDesktop) restoreFocusRef.current = document.activeElement as HTMLElement | null
    const timer = window.setTimeout(
      () => {
        if (document.querySelector('[data-radix-popper-content-wrapper], [data-picker]')) return
        editorRef.current?.focus({ atEnd: true })
      },
      isDesktop ? 120 : 200,
    )
    return () => {
      window.clearTimeout(timer)
      if (isDesktop) restoreFocusRef.current?.focus?.()
    }
  }, [open, isDesktop])

  // 关闭即保存：手机的遮罩 / 下滑 / 返回键、桌面的 X / Esc、没有代码库时去选库，
  // 所有出口都走这里。草稿本来就在自动保存，这里补写一次防抖窗口内的最后一段输入。
  const requestClose = () => {
    saveDraftNow()
    closeCreateTask()
  }

  useEffect(() => {
    if (!open || !isDesktop) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // 上层弹层 / 预览开着时 Esc 先关它，不把创建层一起关掉。
      // 用 capture 抢在上层弹层的 document 监听之前判断：否则上层已关掉，这里再看到的就是「没有弹层」。
      if (hasVisibleDialog()) return
      // 标注页开着时 Esc 只关标注（标注页自己消费），不把创建层一起关掉。
      if (annotation.target) return
      requestClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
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
  // 只有「所有团队都没有可选库」才算真的没库（此时点击才去代码库页添加）。
  // 当前团队没库、别的团队有库不算：选择器本身就能跨团队选，选完团队跟着切；
  // 这种情况下 repoId 保持 null，行上自然显示「选择代码库」。
  // 注意 #185 的约束是「默认落点不自动跨团队」，不是「不许手动选别队」。
  const noRepo = !loading && allSelectableRepos.length === 0
  const title = splitTaskInput(text).title
  const canSend =
    Boolean(title) && repoId !== null && !loading && !noRepo && !uploading && !submitting
  // 重复任务必须有默认智能体：没有 @ 任何智能体时，@ 按钮进入提醒态。
  const recurringAgentMissing =
    recurring.isRecurring &&
    mergeMentionedAgentChanges(mentionedAgentIds, agentChanges).length === 0

  const scheduleLabel = !recurring.isRecurring
    ? '重复'
    : recurring.triggerMode === 'manual'
      ? '手动触发'
      : '定时触发'

  /**
   * 子层关闭后回编辑器继续写：焦点回原光标处，不重设 selection。
   *
   * 选中和取消同一处理——创建层是一次写作，回到输入区就是要继续写；
   * 键盘弹不弹交给平台（Android WebView 会弹，iOS 由系统策略决定）。
   */
  const focusEditor = (delay = 150) => {
    window.setTimeout(() => editorRef.current?.focus(), delay)
  }

  // 标注页是整屏层：打开时焦点被移出正文，手机键盘随之收起；
  // 收起后要把焦点还给正文、恢复输入状态，和代码库 / 重复 / 成员选择器关闭后一致。
  const annotationOpen = annotation.target !== null
  const annotationOpenRef = useRef(false)
  useEffect(() => {
    const wasOpen = annotationOpenRef.current
    annotationOpenRef.current = annotationOpen
    if (!open || !wasOpen || annotationOpen) return
    const timer = window.setTimeout(() => editorRef.current?.focus(), 150)
    return () => window.clearTimeout(timer)
  }, [open, annotationOpen])

  const insertAgent = (agentId: number) => {
    const agent = agents.find((item) => item.id === agentId)
    editorRef.current?.insertMention(agentId, agent?.name ?? '智能体')
  }

  const send = async () => {
    if (!canSend || repoId === null) return
    // 标注页开着时不提交：Ctrl/⌘+Enter 走同一个入口，不能靠按钮被遮住来拦。
    if (annotation.target) {
      toast.error('先完成或关闭标注，再创建任务')
      return
    }
    const client = getClient()
    if (!client) return
    const mentioned = editorRef.current?.getMentionedAgentIds() ?? []
    const merged = mergeMentionedAgentChanges(mentioned, agentChanges)
    if (recurring.isRecurring && merged.length === 0) {
      // toast 讲为什么，选择层给怎么选：同一次点击里两件事一起发生。
      toast.error('重复任务需要 @ 一个智能体')
      setMemberOpen(true)
      return
    }
    // 附件引用在正文里（传完就落进描述），这里不再另外拼接
    const description = text.trim()
    setSubmitting(true)
    try {
      // 新任务的时区只有客户端知道：用当前设备时区；取不到时不落 UTC，走错误提示。
      const timezone = requireDeviceTimeZone()
      const base = {
        teamId: teamId ?? undefined,
        repoId,
        title: title as string,
        description,
        timezone,
        agentChanges: merged.length > 0 ? merged : undefined,
      }
      let params: Parameters<typeof client.task.create>[0]
      if (!recurring.isRecurring) {
        params = { ...base, isRecurring: false }
      } else if (recurring.triggerMode === 'manual') {
        params = { ...base, isRecurring: true, recurrenceRule: null, dtstart: null }
      } else {
        const { recurrenceRule, dtstart } = draftToRrule(recurring.draft, timezone)
        params = { ...base, isRecurring: true, recurrenceRule, dtstart }
      }
      const task = await client.task.create(params)
      clearCreateTaskDraft(draftStore)
      clearInlineGroup(`create:${currentUserId ?? 'anon'}`)
      const prefill = prefillRef.current
      prefillRef.current = null
      setSkippedFileNames([])
      prefill?.onCreated?.(task.id)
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

  const contextRow = (
    <div className="mx-4 flex h-11 items-center gap-1 border-b border-[#F0F1F3]">
      <button
        type="button"
        onClick={() => {
          if (noRepo) {
            requestClose()
            navigate('/repos')
            return
          }
          setRepoPickerOpen(true)
        }}
        className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg text-left transition-opacity hover:opacity-70 active:opacity-60"
      >
        {/* 图标统一包一层定尺寸容器，配合文字的 leading-none，避免 SVG 与文本行高不一致导致视觉不居中 */}
        <span className="flex size-4 shrink-0 items-center justify-center leading-none">
          {loading ? (
            <Loader2 size={16} className="animate-spin text-[#5f6770]" />
          ) : noRepo ? (
            <AlertCircle size={16} className="text-[#B26A00]" />
          ) : (
            <span style={{ color: '#5f6770' }}>
              <RepoTypeIcon type={repo?.repoType ?? 'git'} size={16} />
            </span>
          )}
        </span>
        <span
          className={`truncate text-[15px] leading-none ${noRepo || loading ? 'text-[#8A9199]' : 'text-[#333]'}`}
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
        {skippedFileNames.length > 0 && (
          <p className="mb-2 rounded-lg bg-[#FFF7E6] px-3 py-2 text-[13px] leading-5 text-[#8A5A00]">
            {skippedFilesHint(skippedFileNames)}
          </p>
        )}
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
          allowedCategories={['agent', 'credential', 'repo', 'user']}
          repoId={repoId ?? undefined}
          teamId={teamId ?? undefined}
          onTriggerMention={() => setMemberOpen(true)}
          onAttachmentPreview={pushPreviewTarget}
          onInlineImageAnnotate={annotation.openFromNode}
          onInlineImageRemoved={annotation.handleNodeRemoved}
          onUploadingChange={setUploading}
          fillHeight={isDesktop}
          persistUploads
          focusAfterInsert
          uploadCacheKey={`create:${currentUserId ?? 'anon'}`}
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
          leadingActions={
            <button
              type="button"
              onClick={() => setMemberOpen(true)}
              // 提醒态沿用「选中 / 有状态 = 浅蓝底 + 主色」这套既有语言，不引入新符号。
              className={`inline-flex h-9 w-9 items-center justify-center rounded-full transition-all active:scale-95 ${
                recurringAgentMissing
                  ? 'bg-[#EAF3FE] text-[#1976D2] hover:text-[#1976D2]'
                  : 'text-[#999] hover:bg-[#F5F5F5] hover:text-[#333]'
              }`}
              title={recurringAgentMissing ? '添加默认智能体' : '添加成员'}
              aria-label={recurringAgentMissing ? '添加默认智能体' : '添加成员'}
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
      {!isDesktop && (
        // 关闭即保存草稿，遮罩 / 下滑 / 返回键都可以直接关闭，不会丢内容。
        // 弹层常驻、由 open 驱动：关闭要走抽屉自己的收起动画，不能在关闭瞬间整层卸载。
        <Modal
          open={open}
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

      {open && annotation.target && (
        <FullscreenSheet
          open
          onClose={annotation.cancel}
          title={annotation.target.name || '图片'}
          header={null}
          variant="viewer"
          bodyClassName="relative overflow-hidden"
          footer={
            <ImageAnnotationActions
              strokes={annotation.strokes}
              saving={annotation.saving}
              onUndo={() => annotation.setStrokes(annotation.annotationRef.current?.undo() ?? 0)}
              onDone={() => void annotation.done()}
            />
          }
        >
          <ImageAnnotation
            ref={annotation.annotationRef}
            src={annotation.target.src}
            title={annotation.target.name || '图片'}
            onClose={annotation.cancel}
            onStrokeCountChange={annotation.setStrokes}
          />
        </FullscreenSheet>
      )}

      {open && (
        <AttachmentPreviewDialog
          target={previewTarget}
          onClose={popPreviewTarget}
          nested={previewTargets.length > 1}
          onPreviewRequest={pushPreviewTarget}
        />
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
        onClose={() => {
          setRepoPickerOpen(false)
          focusEditor()
        }}
      />

      <RepeatSheet
        open={scheduleOpen}
        onClose={() => {
          setScheduleOpen(false)
          focusEditor()
        }}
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
        onAfterClose={() => focusEditor(50)}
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
    </>
  )
}

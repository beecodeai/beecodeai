/**
 * 从系统分享进入的全屏「分享到任务」面板。
 *
 * 选任务：点任务行就把内容交给任务详情（交接 store），由输入框继续处理（上传 / 大文件入队 / 用户自己发送）。
 * 新建任务：列表第一张卡，打开现有创建任务层，把分享的文字和小文件预填进去；面板不预览内容、不直接上传。
 */
import { Loader2, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { TaskCard } from '@/components/tasks/task-card'
import { Button } from '@/components/ui'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { ATTACHMENT_UPLOAD_MAX_BYTES } from '@/lib/sdk/modules/attachment'
import { filterShareTargetTasks } from '@/lib/share-target'
import { useCreateTaskStore } from '@/services/create-task-store'
import { normalizeSharedSize } from '@/services/large-file-source'
import { useRepoStore } from '@/services/repo-store'
import {
  clearPendingShare,
  readSharedItem,
  type SharePayload,
} from '@/services/share-target-native'
import { handOffTaskShare, type SharedItem } from '@/services/share-target-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'

/**
 * 从 content:// 读文件的上限。正常情况下读 10 MiB 只是秒级，但分享来源进程已经退出、
 * URI 授权失效时，WebView 的请求可能一直不返回——卡片会永远停在「正在准备…」，
 * 新建任务这个唯一入口就点不开了。超过上限按读失败处理，恢复卡片并提示重新分享。
 * 10 MiB（附件上限）按最慢 1 MB/s 的来源算约 10 秒，留一倍余量。
 */
const SHARE_ITEM_READ_TIMEOUT_MS = 20_000

function readSharedItemWithTimeout(item: SharedItem): Promise<File> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error('读取「' + item.name + '」超时')),
      SHARE_ITEM_READ_TIMEOUT_MS,
    )
    readSharedItem(item).then(
      (file) => {
        window.clearTimeout(timer)
        resolve(file)
      },
      (error: unknown) => {
        window.clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function ShareToTaskPanel({
  sharing,
  onClose,
}: {
  sharing: SharePayload | null
  onClose: () => void
}) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [preparing, setPreparing] = useState(false)
  /** 同一次分享已经预填过：关闭创建层再点卡时只重开草稿，不再追加一份正文和附件。 */
  const prefilledShareIdRef = useRef<string | null>(null)
  const openTaskIds = useTaskStore((state) => state.openTaskIds)
  const taskById = useTaskStore((state) => state.taskById)
  const isUnread = useTaskStore((state) => state.isUnread)
  const isMentioned = useTaskStore((state) => state.isMentioned)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  const tasksLoading = useTaskStore((state) => state.loading)
  const getRepo = useRepoStore((state) => state.getRepo)
  const teams = useTeamStore((state) => state.teams)
  const openCreateTaskWithPrefill = useCreateTaskStore((state) => state.openCreateTaskWithPrefill)

  const open = sharing !== null

  // 打开时后台刷新一次列表；失败保留缓存，不阻塞选择。
  useEffect(() => {
    if (!open) return
    void refreshTaskLists().catch(() => undefined)
  }, [open, refreshTaskLists])

  // 每次新分享都从干净状态开始：上一次的搜索词和准备态不能带到这次。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只按分享 id 重置，其它字段变化不需要重置
  useEffect(() => {
    setQuery('')
    setPreparing(false)
    prefilledShareIdRef.current = null
  }, [sharing?.id])

  const tasks = useMemo(() => {
    const teamNameById = new Map(teams.map((team) => [team.id, team.name]))
    return openTaskIds
      .map((id) => taskById[id])
      .filter((task) => task !== undefined)
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map((task) => ({
        task,
        id: task.id,
        title: task.title ?? '',
        repoName: task.repoId === null ? null : (getRepo(task.repoId)?.name ?? null),
        teamName: teamNameById.get(task.teamId) ?? null,
      }))
  }, [openTaskIds, taskById, teams, getRepo])

  const filtered = useMemo(() => filterShareTargetTasks(tasks, query), [tasks, query])

  if (!sharing) return null

  const text = [sharing.subject, sharing.text].filter(Boolean).join('\n\n').trim()
  const items = sharing.items
  const largeNames = items
    .filter((item) => {
      const size = normalizeSharedSize(item.sizeBytes)
      return size !== null && size > ATTACHMENT_UPLOAD_MAX_BYTES
    })
    .map((item) => item.name)
  const showNewTask = query.trim() === ''

  // 大文件要不要走任务电脑工作区，取决于大小；未知就现在拦下，别等进了任务再失败。
  // 只有缺失 / -1 算未知；0 字节是合法空文件，照常走附件上传。
  const unknownItem = items.find((item) => normalizeSharedSize(item.sizeBytes) === null)
  const blockUnknownSize = () => {
    if (!unknownItem) return false
    toast.error('无法确定「' + unknownItem.name + '」的大小，请改用任务电脑上的文件')
    return true
  }

  const pick = (taskId: number) => {
    if (blockUnknownSize()) return
    handOffTaskShare({ id: sharing.id, taskId, text, items })
    void clearPendingShare(sharing.id).catch(() => undefined)
    onClose()
    navigate(`/home/tasks/${taskId}`, { replace: true })
  }

  // 新建任务：把这回分享交给创建任务层。小文件读成 File 一起预填；
  // 超过附件上限的文件放不进创建层（没有任务就没有执行者电脑），跳过并在创建层提示。
  const startNewTask = async () => {
    if (preparing || blockUnknownSize()) return
    setPreparing(true)
    try {
      // 第二次点卡（取消过创建层）：草稿里已经有这次分享的正文和附件，只重开，不再追加。
      const alreadyPrefilled = prefilledShareIdRef.current === sharing.id
      const files: File[] = []
      if (!alreadyPrefilled) {
        for (const item of items) {
          const size = normalizeSharedSize(item.sizeBytes)
          if (size === null || size > ATTACHMENT_UPLOAD_MAX_BYTES) continue
          try {
            files.push(await readSharedItemWithTimeout(item))
          } catch {
            toast.error('无法读取「' + item.name + '」，请重新分享')
          }
        }
      }
      // 只有大文件时也把创建层打开：这张卡是分享面板里唯一的新建入口，点不开就断了
      // 「建好任务 → 分配执行者 → 在任务里上传」这条路。正文用文件名兜底，用户可改。
      const fallbackName = alreadyPrefilled ? '' : (files[0]?.name ?? largeNames[0] ?? '')
      if (!alreadyPrefilled && !text && !fallbackName) {
        toast.error('没有读取到分享的内容，请重新分享')
        return
      }
      openCreateTaskWithPrefill({
        text: alreadyPrefilled ? '' : text || fallbackName,
        files,
        // 大文件提示和创建成功回调每次都要带上：第二次打开也要能关面板、清 pending share。
        skippedFileNames: largeNames,
        onCreated: () => {
          void clearPendingShare(sharing.id).catch(() => undefined)
          onClose()
        },
      })
      prefilledShareIdRef.current = sharing.id
    } finally {
      setPreparing(false)
    }
  }

  const newTaskCard = (
    <button
      type="button"
      onClick={() => void startNewTask()}
      disabled={preparing}
      aria-busy={preparing}
      className="relative w-full cursor-pointer text-left transition-colors duration-100 active:bg-slate-50 disabled:cursor-default"
    >
      {/* 图标块跨标题 + 副标题两行，和任务卡同一套 px-4 py-3 / 12px 副行；不额外加边框和底色。 */}
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          {preparing ? (
            <Loader2 size={20} className="animate-spin" aria-hidden="true" />
          ) : (
            <Plus size={20} strokeWidth={2.2} aria-hidden="true" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="min-w-0 text-[16px] font-medium leading-snug text-slate-900">
            新建任务
          </span>
          <span className="min-w-0 truncate text-[12px] leading-4 text-slate-400">
            {preparing ? '正在准备…' : '用这条分享新建任务，内容会预填好'}
          </span>
        </span>
      </div>
    </button>
  )

  return (
    <FullscreenSheet
      open
      onClose={onClose}
      title="分享到任务"
      variant="form"
      className="bg-[#f2f3f5]"
      bodyClassName="flex flex-col overflow-hidden pb-[var(--safe-area-bottom)]"
    >
      <div className="shrink-0 px-3 pt-3">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索任务"
          className="h-11 w-full rounded-xl border-0 bg-white px-3 text-[15px] text-slate-900 outline-none placeholder:text-slate-400"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {tasksLoading && openTaskIds.length === 0 ? (
          // 冷启动刚收到分享时任务列表还没回来：用和首页一致的加载样式，不显示新建任务卡。
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <RefreshCw size={16} className="animate-spin" />
            正在加载任务…
          </div>
        ) : filtered.length === 0 && !showNewTask ? (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center">
            <p className="text-[15px] font-medium text-slate-900">没有找到相关任务</p>
            <Button
              variant="ghost"
              size="sm"
              className="mt-2 h-9 px-3 text-[14px]"
              onClick={() => setQuery('')}
            >
              清除搜索
            </Button>
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl bg-white">
            {/* 没有搜索时，「新建任务」固定是第一张卡；样式与任务卡一致。 */}
            {showNewTask && newTaskCard}
            {filtered.map(({ task }, index) => (
              <div
                key={task.id}
                className={showNewTask || index > 0 ? 'border-t border-slate-100' : undefined}
              >
                <TaskCard
                  task={task}
                  isUnread={isUnread(task.id)}
                  isMentioned={isMentioned(task.id)}
                  timeBasis="activity"
                  onClick={() => pick(task.id)}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </FullscreenSheet>
  )
}

/**
 * 从系统分享进入的全屏「分享到任务」面板。
 *
 * 只做一件事：选任务。点任务行就把内容交给任务详情（交接 store），
 * 由输入框继续处理（上传 / 大文件入队 / 用户自己发送）；面板不预览内容、不发请求、不上传。
 */
import { RefreshCw, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { TaskCard } from '@/components/tasks/task-card'
import { Button } from '@/components/ui'
import { filterShareTargetTasks } from '@/lib/share-target'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { normalizeSharedSize } from '@/services/large-file-source'
import { useRepoStore } from '@/services/repo-store'
import { clearPendingShare, type SharePayload } from '@/services/share-target-native'
import { handOffTaskShare } from '@/services/share-target-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'

export function ShareToTaskPanel({
  sharing,
  onClose,
}: {
  sharing: SharePayload | null
  onClose: () => void
}) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const openTaskIds = useTaskStore((state) => state.openTaskIds)
  const taskById = useTaskStore((state) => state.taskById)
  const isUnread = useTaskStore((state) => state.isUnread)
  const isMentioned = useTaskStore((state) => state.isMentioned)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  const tasksLoading = useTaskStore((state) => state.loading)
  const getRepo = useRepoStore((state) => state.getRepo)
  const teams = useTeamStore((state) => state.teams)

  const open = sharing !== null

  // 打开时后台刷新一次列表；失败保留缓存，不阻塞选择。
  useEffect(() => {
    if (!open) return
    void refreshTaskLists().catch(() => undefined)
  }, [open, refreshTaskLists])

  // 每次新分享都从干净状态开始：上一次的搜索词和失败预览不能带到这次。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只按分享 id 重置，其它字段变化不需要重置
  useEffect(() => {
    setQuery('')
  }, [sharing?.id])

  // 返回键先关面板，不退出当前页面。
  useEffect(() => {
    if (!open) return
    return pushOverlayBackHandler(onClose)
  }, [open, onClose])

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

  const pick = (taskId: number) => {
    // 大文件要不要走任务电脑工作区，取决于大小；未知就现在拦下，别等进了任务再失败。
    // 只有缺失 / -1 算未知；0 字节是合法空文件，照常走附件上传。
    const unknown = items.find((item) => normalizeSharedSize(item.sizeBytes) === null)
    if (unknown) {
      toast.error('无法确定「' + unknown.name + '」的大小，请改用任务电脑上的文件')
      return
    }
    handOffTaskShare({ id: sharing.id, taskId, text, items })
    void clearPendingShare(sharing.id).catch(() => undefined)
    onClose()
    navigate(`/home/tasks/${taskId}`, { replace: true })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-[#f2f3f5]"
      // 全屏面板从视口顶开始盖，标题栏要让开状态栏与底部手势条。
      style={{
        paddingTop: 'var(--safe-area-top)',
        paddingBottom: 'var(--safe-area-bottom)',
      }}
    >
      <header className="flex h-12 shrink-0 items-center bg-white px-2">
        <Button variant="ghost" size="icon" aria-label="关闭" onClick={onClose}>
          <X size={22} strokeWidth={1.8} />
        </Button>
        <h1 className="flex-1 text-center text-[17px] font-semibold text-slate-900">分享到任务</h1>
        <span className="w-11" aria-hidden="true" />
      </header>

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
          // 冷启动刚收到分享时任务列表还没回来：用和首页一致的加载样式，不能显示「还没有任务」。
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <RefreshCw size={16} className="animate-spin" />
            正在加载任务…
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-8 text-center">
            <p className="text-[15px] font-medium text-slate-900">
              {query.trim() ? '没有找到相关任务' : '还没有任务'}
            </p>
            {query.trim() ? (
              <Button
                variant="ghost"
                size="sm"
                className="mt-2 h-9 px-3 text-[14px]"
                onClick={() => setQuery('')}
              >
                清除搜索
              </Button>
            ) : (
              <p className="mt-1 text-[13px] leading-5 text-slate-500">先创建任务，再分享内容</p>
            )}
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl bg-white">
            {filtered.map(({ task }, index) => (
              <div key={task.id} className={index > 0 ? 'border-t border-slate-100' : undefined}>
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
    </div>
  )
}

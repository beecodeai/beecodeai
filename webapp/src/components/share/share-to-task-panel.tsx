/**
 * 从系统分享进入的全屏「分享到任务」面板。
 *
 * 只做两件事：确认分享内容、点一个任务。点任务行就把内容交给任务详情（交接 store），
 * 由输入框继续处理（上传 / 大文件入队 / 用户自己发送）；面板本身不发请求、不上传。
 */
import { Capacitor } from '@capacitor/core'
import { X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { getFileIcon } from '@/components/tasks/attachment-utils'
import { TaskCard } from '@/components/tasks/task-card'
import { Button } from '@/components/ui'
import { ATTACHMENT_UPLOAD_MAX_BYTES } from '@/lib/sdk/modules/attachment'
import { filterShareTargetTasks } from '@/lib/share-target'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { useRepoStore } from '@/services/repo-store'
import { clearPendingShare, type SharePayload } from '@/services/share-target-native'
import { handOffTaskShare } from '@/services/share-target-store'
import { useTaskStore } from '@/services/task-store'
import { useTeamStore } from '@/services/team-store'

function formatSize(bytes: number | null): string {
  if (bytes === null || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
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
  // 预览加载失败的条目：提供方没给读权限时 <img> 会空白，退回文件图标并保留文件名。
  const [brokenPreviewUris, setBrokenPreviewUris] = useState<string[]>([])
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
    setBrokenPreviewUris([])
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
    handOffTaskShare({ id: sharing.id, taskId, text, items })
    void clearPendingShare(sharing.id).catch(() => undefined)
    onClose()
    navigate(`/home/tasks/${taskId}`, { replace: true })
  }

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#f2f3f5]">
      <header className="flex h-12 shrink-0 items-center bg-white px-2">
        <Button variant="ghost" size="icon" aria-label="关闭" onClick={onClose}>
          <X size={22} strokeWidth={1.8} />
        </Button>
        <h1 className="flex-1 text-center text-[17px] font-semibold text-slate-900">分享到任务</h1>
        <span className="w-11" aria-hidden="true" />
      </header>

      <section className="mx-3 mt-3 rounded-2xl bg-white p-4">
        {text && (
          <p className="line-clamp-4 break-words text-[15px] leading-6 text-slate-900">{text}</p>
        )}
        {items.length > 0 && (
          <div className={text ? 'mt-3 flex gap-2 overflow-x-auto' : 'flex gap-2 overflow-x-auto'}>
            {items.map((item) => {
              const isImage = (item.mimeType ?? '').startsWith('image/')
              const showImage = isImage && !brokenPreviewUris.includes(item.uri)
              const Icon = getFileIcon(item.name)
              const size = formatSize(item.sizeBytes)
              const large = (item.sizeBytes ?? 0) > ATTACHMENT_UPLOAD_MAX_BYTES
              return (
                <div key={item.uri} className="flex w-[88px] shrink-0 flex-col items-center gap-1">
                  {showImage ? (
                    <img
                      src={Capacitor.convertFileSrc(item.uri)}
                      alt={item.name}
                      className="h-[72px] w-[72px] rounded-lg object-cover"
                      onError={() =>
                        setBrokenPreviewUris((current) =>
                          current.includes(item.uri) ? current : [...current, item.uri],
                        )
                      }
                    />
                  ) : (
                    <span className="flex h-[72px] w-[72px] items-center justify-center rounded-lg bg-slate-100 text-slate-500">
                      <Icon size={26} strokeWidth={1.6} aria-hidden="true" />
                    </span>
                  )}
                  <span className="w-[88px] truncate text-center text-[11px] leading-4 text-slate-400">
                    {item.name}
                  </span>
                  <span className="w-[88px] text-center text-[11px] leading-4 text-slate-400">
                    {size}
                  </span>
                  {/* 72px 卡里放不下「{大小} · 保存到任务电脑」一行，拆成两行避免词中断行 */}
                  {large && (
                    <span className="w-[88px] text-center text-[11px] leading-4 text-slate-400">
                      保存到任务电脑
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>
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
          // 冷启动刚收到分享时任务列表还没回来：先给骨架行，不能显示「还没有任务」。
          <div className="overflow-hidden rounded-2xl bg-white">
            {[0, 1, 2, 3].map((row) => (
              <div
                key={row}
                className={row > 0 ? 'border-t border-slate-100 px-4 py-3' : 'px-4 py-3'}
              >
                <div className="h-4 w-2/3 animate-pulse rounded bg-slate-100" />
                <div className="mt-2 h-3 w-1/3 animate-pulse rounded bg-slate-100" />
              </div>
            ))}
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

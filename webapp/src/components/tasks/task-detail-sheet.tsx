/**
 * TaskDetailSheet — 任务详情 Bottom Sheet
 *
 * 信息分组：标题 / 任务引用（可复制）/ 状态 / 阶段（纯展示）/ 统计 / 时间 / 重复配置
 * 点击 DrawerHeader 右上角铅笔图标跳转 Task 编辑页。
 */
import { Check, Copy, CornerDownRight, Pencil, UserMinus, UserRoundCheck } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { ChangeRepoDialog } from '@/components/tasks/change-repo-dialog'
import { SetParentDialog } from '@/components/tasks/set-parent-dialog'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { Switch } from '@/components/ui/switch'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReference } from '@/lib/display-labels'
import { describeRrule } from '@/lib/rrule-utils'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'
import { formatDateTime } from '@/utils/time-format'

interface TaskDetailSheetProps {
  task: TaskConfig
  repoName?: string | null
  /** 事件日志，用于统计评论数 / 事件数 */
  eventLogs: TaskEvent[]
  open: boolean
  onClose: () => void
  /** 移除所有 Agent，将任务移至待办 */
  onMoveToPending: () => Promise<void>
  onAutoFollowUpChange: (enabled: boolean) => Promise<void>
}

export function TaskDetailSheet({
  task,
  repoName,
  eventLogs,
  open,
  onClose,
  onMoveToPending,
  onAutoFollowUpChange,
}: TaskDetailSheetProps) {
  const navigate = useNavigate()
  const agents = useAgentStore((state) => state.agents)
  const isClosed = task.status === 'closed'
  const [changeRepoDialogOpen, setChangeRepoDialogOpen] = useState(false)
  const [setParentDialogOpen, setSetParentDialogOpen] = useState(false)
  const [pendingMoving, setPendingMoving] = useState(false)
  const [pendingAutoFollowUp, setPendingAutoFollowUp] = useState(false)
  const { copy, copied } = useClipboard()
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const users = useUserStore((state) => state.users)
  const getUser = useUserStore((state) => state.getUser)
  const setOwner = useTaskStore((state) => state.setOwner)
  const setWatching = useTaskStore((state) => state.setWatching)
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false)
  const [pendingOwner, setPendingOwner] = useState(false)
  const [pendingWatching, setPendingWatching] = useState(false)
  const ownerCandidates = users.filter((user) => user.status === 'active')

  const handleSetOwner = async (userId: number | null) => {
    setPendingOwner(true)
    try {
      await setOwner(task.id, userId)
      setOwnerPickerOpen(false)
      toast.success(userId === null ? '已取消负责人' : '已设置负责人')
    } catch {
      toast.error('设置负责人失败')
    } finally {
      setPendingOwner(false)
    }
  }

  const handleWatchingChange = async (enabled: boolean) => {
    setPendingWatching(true)
    try {
      await setWatching(task.id, enabled)
    } catch {
      toast.error('更新关注状态失败')
    } finally {
      setPendingWatching(false)
    }
  }

  const hasAnyAgent = task.agentIds.length > 0 || task.pausedAgentIds.length > 0

  // 统计：所有带 Markdown 正文的时间线事件
  const commentCount = eventLogs.filter((e) => {
    if (e.type === 'comment' || e.type === 'auto_follow_up' || e.type === 'pull_request_merged')
      return true
    if (e.type === 'workflow_action') return true
    return false
  }).length
  const eventCount = eventLogs.length

  const handleEdit = () => {
    onClose()
    navigate(`/home/tasks/${task.id}/edit`)
  }

  const handleCopyTaskId = () => {
    const markdown = `[${formatTaskReference(task.id, repoName)}](mention://task/${task.id})`
    copy(markdown)
  }

  const handleMoveToPending = async () => {
    setPendingMoving(true)
    try {
      await onMoveToPending()
    } finally {
      setPendingMoving(false)
    }
  }

  const handleAutoFollowUpChange = async (enabled: boolean) => {
    setPendingAutoFollowUp(true)
    try {
      await onAutoFollowUpChange(enabled)
    } finally {
      setPendingAutoFollowUp(false)
    }
  }

  const autoFollowUpStatus = getAutoFollowUpStatus(task)

  return (
    <Drawer open={open} onOpenChange={(v) => !v && onClose()}>
      <DrawerContent>
        <DrawerHeader className="pb-2 relative">
          <DrawerTitle className="text-center">任务详情</DrawerTitle>
          <DrawerDescription className="sr-only">任务状态、自动跟进和其他配置</DrawerDescription>
          <button
            type="button"
            onClick={handleEdit}
            className="absolute right-4 top-1/2 -translate-y-1/2 w-9 h-9 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 active:scale-95 transition-all"
            aria-label="编辑任务"
          >
            <Pencil size={18} className="text-slate-900" />
          </button>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-4 space-y-5">
          {/* 标题 */}
          <div>
            <p className="text-[16px] text-slate-900 leading-snug font-medium">{task.title}</p>
          </div>

          {/* 任务 ID + 复制 */}
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-slate-500 font-mono truncate flex-1 min-w-0">
              {formatTaskReference(task.id, repoName)}
            </span>
            <button
              type="button"
              onClick={handleCopyTaskId}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[12px] font-medium text-slate-600 hover:bg-slate-100 active:scale-95 transition-all shrink-0"
              title="复制任务引用（mention markdown）"
            >
              {copied ? <Check size={12} className="text-green-500" /> : <Copy size={12} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>

          {/* 状态 */}
          <div className="flex items-center gap-2">
            <span className="text-[14px] text-slate-500 shrink-0">状态：</span>
            {isClosed ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-purple-600 shrink-0"
                role="img"
                aria-label="已关闭"
              >
                <path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z" />
                <path d="m9 12 2 2 4-4" />
              </svg>
            ) : (
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="currentColor"
                className="text-green-600 shrink-0"
                role="img"
                aria-label="开放中"
              >
                <path d="M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z" />
                <path d="M8 0a8 8 0 110 16A8 8 0 018 0zM1.5 8a6.5 6.5 0 1013 0 6.5 6.5 0 00-13 0z" />
              </svg>
            )}
            <span className={cn('text-[14px]', isClosed ? 'text-purple-600' : 'text-green-600')}>
              {isClosed ? 'closed' : 'open'}
            </span>
          </div>

          {/* 父任务（仅子任务） */}
          {task.parentTaskId !== null && (
            <div className="flex items-center gap-2">
              <span className="text-[14px] text-slate-500 shrink-0">父任务：</span>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  navigate(`/home/tasks/${task.parentTaskId}`)
                }}
                className="min-w-0 truncate text-left text-[14px] text-primary active:opacity-70"
              >
                {task.parentTitle ?? `#${task.parentTaskId}`}
              </button>
            </div>
          )}

          {/* 协作：负责人 + 关注动态 */}
          <div className="border-t border-slate-100 space-y-3 pt-4">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[14px] font-medium text-slate-700">负责人</span>
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex min-w-0 items-center gap-1 text-[14px] text-slate-600">
                  {task.ownerUserId != null ? (
                    <>
                      <UserRoundCheck
                        size={15}
                        className="shrink-0 text-slate-500"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {getUser(task.ownerUserId)?.displayName ?? '未知成员'}
                      </span>
                    </>
                  ) : (
                    <span className="text-slate-400">未指派</span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setOwnerPickerOpen((value) => !value)}
                  disabled={pendingOwner}
                  className="shrink-0 rounded-md px-2 py-1 text-[13px] font-medium text-primary hover:bg-primary/10 active:scale-95 disabled:opacity-50"
                >
                  {task.ownerUserId == null ? '认领/转交' : '转交'}
                </button>
              </div>
            </div>
            {ownerPickerOpen && (
              <div className="max-h-56 overflow-auto rounded-lg border border-slate-100">
                {ownerCandidates.map((candidate) => (
                  <button
                    type="button"
                    key={candidate.id}
                    disabled={pendingOwner}
                    onClick={() => void handleSetOwner(candidate.id)}
                    className="flex w-full items-center gap-2 border-b border-slate-100 px-3 py-2 text-left last:border-0 hover:bg-slate-50 disabled:opacity-50"
                  >
                    <span className="min-w-0 flex-1 truncate text-[14px] text-slate-800">
                      {candidate.displayName}
                      {candidate.id === currentUserId ? '（我）' : ''}
                    </span>
                  </button>
                ))}
                {!hasAnyAgent && (
                  <button
                    type="button"
                    disabled={pendingOwner}
                    onClick={() => void handleSetOwner(null)}
                    className="flex w-full items-center gap-2 border-t border-slate-100 px-3 py-2 text-left text-[14px] text-orange-600 hover:bg-orange-50 disabled:opacity-50"
                  >
                    取消负责人
                  </button>
                )}
              </div>
            )}
            <div className="flex items-center justify-between gap-4">
              <span className="text-[14px] font-medium text-slate-700">关注动态</span>
              <Switch
                aria-label="关注动态"
                checked={task.watching === true}
                disabled={pendingWatching}
                onCheckedChange={(enabled) => void handleWatchingChange(enabled)}
              />
            </div>
            <p className="text-[12px] text-slate-500">关注后，任务动态会进入「我的任务」</p>
          </div>

          {/* 统计 */}
          <div className="flex items-center gap-3 text-[13px] text-slate-500">
            <span>💬 {commentCount} 条评论</span>
            <span className="text-slate-300">·</span>
            <span>📌 {eventCount} 个事件</span>
          </div>

          {/* 自动跟进 */}
          <div className="border-t border-slate-100 pt-4 space-y-1.5">
            <div className="flex items-center justify-between gap-4">
              <span className="text-[14px] font-medium text-slate-700">自动跟进</span>
              <Switch
                aria-label="自动跟进"
                checked={task.autoFollowUpEnabled}
                disabled={pendingAutoFollowUp}
                onCheckedChange={(enabled) => void handleAutoFollowUpChange(enabled)}
              />
            </div>
            <p className="text-[12px] text-slate-500">开启后：15 分钟无 Agent 回复时自动跟进</p>
            <p className="text-[12px] text-slate-400">{autoFollowUpStatus}</p>
          </div>

          {/* 时间 */}
          <div className="text-[12px] text-slate-400 space-y-1">
            <p>创建于 {formatDateTime(task.createdAt)}</p>
            <p>更新于 {formatDateTime(task.updatedAt)}</p>
          </div>

          {/* 操作按钮 */}
          {hasAnyAgent && (
            <button
              type="button"
              onClick={handleMoveToPending}
              disabled={pendingMoving}
              className="flex items-center gap-2 w-full px-3 py-2.5 rounded-lg text-[14px] text-orange-600 hover:bg-orange-50 active:scale-[0.98] transition-all disabled:opacity-50"
            >
              <UserMinus size={16} className="text-orange-400" />
              {pendingMoving ? '处理中…' : '移至待办'}
            </button>
          )}

          <button
            type="button"
            onClick={() => setChangeRepoDialogOpen(true)}
            className="flex items-center gap-2 w-full px-3 py-2.5 rounded-lg text-[14px] text-slate-600 hover:bg-slate-50 active:scale-[0.98] transition-all"
          >
            <Copy size={16} className="text-slate-400" />
            更换代码库...
          </button>

          <button
            type="button"
            onClick={() => setSetParentDialogOpen(true)}
            className="flex items-center gap-2 w-full px-3 py-2.5 rounded-lg text-[14px] text-slate-600 hover:bg-slate-50 active:scale-[0.98] transition-all"
          >
            <CornerDownRight size={16} className="text-slate-400" />
            {task.parentTaskId === null ? '设置父任务...' : '更改父任务...'}
          </button>

          {/* 重复任务配置 */}
          {task.isRecurring && (
            <div className="border-t border-slate-100 pt-4 space-y-2">
              <p className="text-[14px] font-medium text-slate-700">重复任务配置</p>
              <div className="text-[13px] text-slate-600 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-500">触发方式</span>
                  <span>{task.recurrenceRule ? '定时触发' : '手动触发'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">规则</span>
                  <span>{describeRrule(task.recurrenceRule, task.dtstart, 'full')}</span>
                </div>
                {task.recurringAgentIds.length > 0 && (
                  <div className="flex justify-between">
                    <span className="text-slate-500">默认执行</span>
                    <span>
                      {task.recurringAgentIds
                        .map(
                          (agentId) =>
                            agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
                        )
                        .join(', ')}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-slate-500">上次触发</span>
                  <span>{task.lastTriggeredAt ? formatDateTime(task.lastTriggeredAt) : '-'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">下次触发</span>
                  <span>{task.nextRunAt ? formatDateTime(task.nextRunAt) : '-'}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </DrawerContent>

      {/* 更换代码库对话框 */}
      <ChangeRepoDialog
        open={changeRepoDialogOpen}
        onClose={() => setChangeRepoDialogOpen(false)}
        taskId={task.id}
        currentRepoId={task.repoId}
      />

      {/* 父任务选择器 */}
      <SetParentDialog
        open={setParentDialogOpen}
        onClose={() => setSetParentDialogOpen(false)}
        task={task}
      />
    </Drawer>
  )
}

function getAutoFollowUpStatus(task: TaskConfig): string {
  if (!task.autoFollowUpEnabled) return '已关闭'
  if (task.status === 'closed') return '已暂停：任务已关闭'
  if (task.workflowStage === 'done') return '已暂停：任务已完成'
  if (!task.executorAgentId || !task.agentIds.includes(task.executorAgentId)) {
    return '已暂停：无在岗执行者'
  }
  return '运行中'
}

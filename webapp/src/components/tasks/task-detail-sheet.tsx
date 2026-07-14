/**
 * TaskDetailSheet — 任务详情 Bottom Sheet
 *
 * 信息分组：标题 / 任务 ID（可复制）/ 状态 / 阶段（纯展示）/ Agent（可待命/恢复）/ 统计 / 时间 / 重复配置
 * 点击 DrawerHeader 右上角铅笔图标跳转 Task 编辑页。
 */
import { Check, Copy, Pause, Pencil, Play, UserMinus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer.js'
import { CopyTaskDialog } from '@/components/tasks/copy-task-dialog'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { useClipboard } from '@/hooks/use-clipboard'
import { describeRrule } from '@/lib/rrule-utils'
import type { TaskConfig, TaskEvent } from '@/lib/schemas/task-events'
import { cn } from '@/lib/utils'
import { useStageStore } from '@/services/stage-store'
import { formatDateTime } from '@/utils/time-format'

interface TaskDetailSheetProps {
  task: TaskConfig
  /** 事件日志，用于统计评论数 / 事件数 */
  eventLogs: TaskEvent[]
  open: boolean
  onClose: () => void
  /** 待命单个 Agent（暂停，保留上下文） */
  onPauseAgent: (agentId: string) => Promise<void>
  /** 恢复单个待命 Agent */
  onResumeAgent: (agentId: string) => Promise<void>
  /** 移除所有 Agent，将任务移至待办 */
  onMoveToPending: () => Promise<void>
}

export function TaskDetailSheet({
  task,
  eventLogs,
  open,
  onClose,
  onPauseAgent,
  onResumeAgent,
  onMoveToPending,
}: TaskDetailSheetProps) {
  const navigate = useNavigate()
  const isClosed = task.status === 'closed'
  // 订阅 stages 变化，确保 Stage 更新时组件重渲染
  const stages = useStageStore((s) => s.stages)
  const stageConfig = useMemo(
    () => (task.stage ? stages.find((s) => s.id === task.stage) : null),
    [stages, task.stage],
  )
  const isOrphaned = task.stage !== null && stageConfig === undefined
  const [actionId, setActionId] = useState<string | null>(null)
  const [copyDialogOpen, setCopyDialogOpen] = useState(false)
  const [pendingMoving, setPendingMoving] = useState(false)
  const { copy, copied } = useClipboard()

  const hasAnyAgent = task.agentIds.length > 0 || task.pausedAgentIds.length > 0

  // 统计：评论数（含 stage_changed 的 auto_comment）、事件数
  const commentCount = eventLogs.filter((e) => {
    if (e.type === 'comment') return true
    if (e.type === 'stage_changed' && (e as { content?: string }).content) return true
    return false
  }).length
  const eventCount = eventLogs.length

  const handleEdit = () => {
    onClose()
    navigate(`/home/tasks/${task.id}/edit`)
  }

  const handleCopyTaskId = () => {
    const markdown = `[#${task.id}](mention://task/${task.id})`
    copy(markdown)
  }

  const handlePauseAgent = async (agentId: string) => {
    setActionId(agentId)
    try {
      await onPauseAgent(agentId)
    } finally {
      setActionId(null)
    }
  }

  const handleResumeAgent = async (agentId: string) => {
    setActionId(agentId)
    try {
      await onResumeAgent(agentId)
    } finally {
      setActionId(null)
    }
  }

  const handleMoveToPending = async () => {
    setPendingMoving(true)
    try {
      await onMoveToPending()
    } finally {
      setPendingMoving(false)
    }
  }

  return (
    <Drawer open={open} onOpenChange={(v) => !v && onClose()}>
      <DrawerContent className="min-h-[50vh] max-h-[85vh]">
        <DrawerHeader className="pb-2 relative">
          <DrawerTitle className="text-center">任务详情</DrawerTitle>
          <button
            type="button"
            onClick={handleEdit}
            className="absolute right-4 top-1/2 -translate-y-1/2 w-9 h-9 flex items-center justify-center rounded-full bg-slate-100 hover:bg-slate-200 active:scale-95 transition-all"
            aria-label="编辑任务"
          >
            <Pencil size={18} className="text-slate-900" />
          </button>
        </DrawerHeader>

        <div className="flex-1 overflow-auto px-4 py-4 space-y-5">
          {/* 标题 */}
          <div>
            <p className="text-[16px] text-slate-900 leading-snug font-medium">{task.title}</p>
          </div>

          {/* 任务描述（截断展示，最大高度 120px） */}
          {task.description && (
            <div className="max-h-[120px] overflow-hidden text-[14px]">
              <MarkdownRenderer
                content={task.description}
                className="text-[14px] leading-relaxed"
                enableImagePreview={false}
              />
            </div>
          )}

          {/* 任务 ID + 复制 */}
          <div className="flex items-center gap-2">
            <span className="text-[13px] text-slate-500 font-mono truncate flex-1 min-w-0">
              {task.id}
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

          {/* 阶段（纯展示） */}
          <div className="flex items-center gap-2">
            <span className="text-[14px] text-slate-500 shrink-0">阶段：</span>
            {task.stage ? (
              <span className={cn('text-[14px]', isOrphaned && 'text-slate-400 line-through')}>
                {task.stage}
                {isOrphaned && '(已删除)'}
              </span>
            ) : (
              <span className="text-[14px] text-slate-400">未设置</span>
            )}
          </div>

          {/* Agent 列表（在岗 + 待命） */}
          <div className="space-y-2">
            <div className="text-[14px] text-slate-500">
              Agent（{task.agentIds.length + task.pausedAgentIds.length}）
            </div>
            {task.agentIds.length === 0 && task.pausedAgentIds.length === 0 ? (
              <p className="text-[13px] text-slate-400 py-2">未分配 Agent</p>
            ) : (
              <div className="space-y-1.5">
                {task.agentIds.map((agentId) => (
                  <div key={agentId} className="flex items-center gap-3 p-2 rounded-lg bg-slate-50">
                    <span className="flex-1 text-[15px] font-medium text-slate-900 truncate">
                      {agentId}
                    </span>
                    <button
                      type="button"
                      onClick={() => handlePauseAgent(agentId)}
                      disabled={actionId === agentId}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[13px] font-medium text-slate-500 hover:bg-slate-200 active:scale-95 transition-all shrink-0 disabled:opacity-50"
                    >
                      <Pause size={14} />
                      待命
                    </button>
                  </div>
                ))}
                {task.pausedAgentIds.map((agentId) => (
                  <div
                    key={agentId}
                    className="flex items-center gap-3 p-2 rounded-lg bg-slate-50 opacity-60"
                  >
                    <span className="flex-1 text-[15px] font-medium text-slate-500 truncate">
                      {agentId}
                      <span className="ml-2 text-[11px] text-slate-400 font-normal">待命</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => handleResumeAgent(agentId)}
                      disabled={actionId === agentId}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[13px] font-medium text-green-600 hover:bg-green-50 active:scale-95 transition-all shrink-0 disabled:opacity-50"
                    >
                      <Play size={14} />
                      恢复
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 统计 */}
          <div className="flex items-center gap-3 text-[13px] text-slate-500">
            <span>💬 {commentCount} 条评论</span>
            <span className="text-slate-300">·</span>
            <span>📌 {eventCount} 个事件</span>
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
            onClick={() => setCopyDialogOpen(true)}
            className="flex items-center gap-2 w-full px-3 py-2.5 rounded-lg text-[14px] text-slate-600 hover:bg-slate-50 active:scale-[0.98] transition-all"
          >
            <Copy size={16} className="text-slate-400" />
            复制到其他项目...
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
                    <span>{task.recurringAgentIds.join(', ')}</span>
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

      {/* 复制任务对话框 */}
      <CopyTaskDialog
        open={copyDialogOpen}
        onClose={() => setCopyDialogOpen(false)}
        taskId={task.id}
        currentRepoId={task.repoId}
      />
    </Drawer>
  )
}

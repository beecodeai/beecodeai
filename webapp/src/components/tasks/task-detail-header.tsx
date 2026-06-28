/**
 * TaskDetailHeader — 任务详情页标题区域
 *
 * 两行标题：状态图标+标题 / repo#num+阶段pill
 * 水平居中，与返回箭头垂直居中
 * 点击主副标题区域弹出 TaskDetailSheet
 */
import { ArrowLeft, RotateCw } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { getStageColor, ORPHANED_STAGE_COLOR } from '@/lib/stage-color'
import { cn } from '@/lib/utils'
import { useStageStore } from '@/services/stage-store'

interface TaskDetailHeaderProps {
  task: TaskConfig
  onClick?: () => void
}

export function TaskDetailHeader({ task, onClick }: TaskDetailHeaderProps) {
  const navigate = useNavigate()
  const isClosed = task.status === 'closed'
  const stageColor = task.stage ? getStageColor(task.stage) : null
  // 订阅 stages 变化，确保 Stage 更新时组件重渲染
  const stages = useStageStore((s) => s.stages)
  const stageConfig = useMemo(
    () => (task.stage ? stages.find((s) => s.id === task.stage) : null),
    [stages, task.stage],
  )
  const isOrphaned = task.stage !== null && stageConfig === undefined

  return (
    <div className="shrink-0 bg-white border-b border-slate-100 w-full">
      <div className="px-4 pt-2 pb-1.5">
        <div className="flex items-center">
          {/* 返回按钮 */}
          <button
            type="button"
            className="w-12 h-8 flex items-center pl-1 hover:bg-slate-100 active:scale-95 transition-all shrink-0"
            onClick={() => navigate(-1)}
          >
            <ArrowLeft size={20} className="text-foreground" />
          </button>

          {/* 标题区域（水平居中，点击弹出 sheet） */}
          <div
            className="flex-1 min-w-0 text-center active:opacity-70 transition-opacity cursor-pointer"
            onClick={onClick}
          >
            {/* 第一行：状态图标 + 标题 */}
            <div className="flex items-center justify-center gap-1.5">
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
              <h1
                className={cn(
                  'text-[17px] font-semibold leading-tight truncate',
                  isClosed ? 'text-slate-500' : 'text-slate-900',
                )}
              >
                {task.title}
              </h1>
              {task.isRecurring && <RotateCw size={14} className="text-slate-400 shrink-0" />}
            </div>

            {/* 第二行：repo#num + 阶段 pill */}
            <div className="flex items-center justify-center gap-1.5 mt-0.5">
              <span className="text-[12px] text-slate-500 shrink-0">
                {task.repoId}#{task.num}
              </span>
              {task.stage && stageColor && (
                <span
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] shrink-0"
                  style={{ backgroundColor: `${stageColor}20`, color: stageColor }}
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: stageColor }}
                  />
                  {task.stage}
                </span>
              )}
              {isOrphaned && (
                <span
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] shrink-0 line-through opacity-60"
                  style={{
                    backgroundColor: `${ORPHANED_STAGE_COLOR}20`,
                    color: ORPHANED_STAGE_COLOR,
                  }}
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{ backgroundColor: ORPHANED_STAGE_COLOR }}
                  />
                  {task.stage}(已删除)
                </span>
              )}
            </div>
          </div>

          {/* 右侧占位，保持对称 */}
          <div className="w-12 shrink-0" />
        </div>
      </div>
    </div>
  )
}

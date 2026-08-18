/**
 * 会话资源行 — 系统页会话列表的单行
 *
 * 展示一个会话的 CPU/内存/IO/进程 + 隔离/熔断状态 + 关闭按钮。
 * 颜色即决策：熔断中红边框微染（系统在处理），高占用进度条变红黄（该手动关）。
 */

import { Loader2, X } from 'lucide-react'
import { Badge } from '@/components/ui'
import { formatTaskReference } from '@/lib/display-labels'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { DaemonResourceSession, RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { cn } from '@/lib/utils'
import { barColor, formatBps, formatBytes, formatCores } from './resource-format'

const ACTIVITY_LABEL = {
  preparing: '准备中',
  opening: '启动中',
  idle: '空闲',
  'turn-running': '运行中',
  'turn-error': '运行异常',
  closing: '关闭中',
} as const

function activityText(session: DaemonResourceSession): string | null {
  const { activity } = session
  if (activity.status === null) return null
  let suffix: string | null = null
  if (activity.status === 'turn-running' && activity.turnAgeMs !== null) {
    suffix = `${Math.max(0, Math.floor(activity.turnAgeMs / 1000))} 秒`
  } else if (activity.status === 'idle' && activity.idleDeadlineMs !== null) {
    suffix = `剩余 ${Math.max(0, Math.ceil((activity.idleDeadlineMs - Date.now()) / 1000))} 秒`
  } else if (activity.runtimeOutputAgeMs !== null) {
    suffix = `输出 ${Math.max(0, Math.floor(activity.runtimeOutputAgeMs / 1000))} 秒前`
  }
  return suffix ? `${ACTIVITY_LABEL[activity.status]} · ${suffix}` : ACTIVITY_LABEL[activity.status]
}

const BREAKER_DIM_LABEL: Record<string, string> = {
  cpu: 'CPU',
  memory: '内存',
  io: 'IO',
  pids: '进程',
}

function MetricBar({ label, pct, valueText }: { label: string; pct: number; valueText: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 shrink-0 text-xs text-muted-foreground">{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all', barColor(pct))}
          style={{ width: `${pct * 100}%` }}
        />
      </div>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{valueText}</span>
    </div>
  )
}

export function SessionResourceRow({
  session,
  taskTitle,
  taskReference,
  agentName,
  closing,
  onClose,
  onClick,
  runtimeInfos,
}: {
  session: DaemonResourceSession
  taskTitle?: string
  taskReference?: string
  agentName?: string
  closing: boolean
  onClose: () => void
  onClick: () => void
  runtimeInfos?: RuntimeInfo[]
}) {
  const interrupted = session.breaker.state === 'interrupted'
  const noop = session.isolation === 'noop'
  const resolvedTaskReference = taskReference || formatTaskReference(session.taskId, null)
  const title = taskTitle?.trim() || session.taskTitle?.trim() || resolvedTaskReference
  const agentLabel = agentName?.trim() || session.agentName?.trim() || '已删除 Agent'
  const cpuPct =
    session.cpu.quotaCores > 0 ? Math.min(1, session.cpu.cores / session.cpu.quotaCores) : 0
  const memPct =
    session.memory.maxBytes > 0
      ? Math.min(1, session.memory.currentBytes / session.memory.maxBytes)
      : 0
  const throttlePct = Math.round(session.cpu.throttleRatio * 100)
  const pidsHot = session.pids.max > 0 && session.pids.current / session.pids.max > 0.8
  const activity = activityText(session)

  return (
    <div
      className={cn('px-4 py-3', interrupted && 'border-l-2 border-destructive bg-destructive/5')}
    >
      {/* 标题行 + 关闭按钮 */}
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          aria-label={`打开会话 ${title}`}
          onClick={onClick}
          className="min-w-0 flex-1 text-left"
        >
          <p className="truncate text-[15px] font-medium text-foreground">{title}</p>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            {title !== resolvedTaskReference && (
              <span className="text-xs text-muted-foreground">{resolvedTaskReference}</span>
            )}
            <span className="text-xs text-muted-foreground">{agentLabel}</span>
            {activity && <span className="text-xs text-muted-foreground">{activity}</span>}
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
              {getRuntimeLabel(session.runtimeType, runtimeInfos)}
            </Badge>
            {interrupted && (
              <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                被压制
                {session.breaker.dimension
                  ? `(${BREAKER_DIM_LABEL[session.breaker.dimension] ?? session.breaker.dimension})`
                  : ''}
              </Badge>
            )}
            {!noop && throttlePct > 0 && (
              <Badge
                variant="outline"
                className="border-destructive/40 px-1.5 py-0 text-[10px] text-destructive"
              >
                ⚡限流{throttlePct}%
              </Badge>
            )}
            {!noop && session.memory.oomKilled && (
              <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
                ⚠️OOM
              </Badge>
            )}
            {noop && (
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                未隔离
              </Badge>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onClose()
          }}
          disabled={closing}
          className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
          title="关闭会话并释放资源"
        >
          {closing ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}
        </button>
      </div>

      {/* 资源指标 */}
      {noop ? (
        <p className="mt-2 text-xs text-muted-foreground">资源未隔离，无法统计/限制该会话</p>
      ) : (
        <div className="mt-2 space-y-1.5">
          <MetricBar
            label="CPU"
            pct={cpuPct}
            valueText={`${formatCores(session.cpu.cores)}/${session.cpu.quotaCores > 0 ? formatCores(session.cpu.quotaCores) : '∞'} 核`}
          />
          <MetricBar
            label="内存"
            pct={memPct}
            valueText={`${formatBytes(session.memory.currentBytes)}/${formatBytes(session.memory.maxBytes)}`}
          />
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              IO 读 {formatBps(session.io.readBps)} · 写 {formatBps(session.io.writeBps)}
            </span>
            <span className={cn('tabular-nums', pidsHot && 'text-destructive')}>
              进程 {session.pids.current}/{session.pids.max}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

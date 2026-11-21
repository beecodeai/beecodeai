import type {
  SessionDesiredReason,
  SessionDesiredState,
  SessionLastStatus,
} from '@/lib/schemas/sessions.js'
import type { ComputerReachability } from '@/services/session-lifecycle.js'
import { formatDateTime } from '@/utils/time-format.js'

const LAST_STATUS_LABELS: Record<NonNullable<SessionLastStatus>, string> = {
  not_running: '未运行',
  preparing: '准备中',
  idle: '空闲',
  turn_running: '执行中',
  turn_error: '上一轮失败',
  background_running: '后台任务',
  ended: '编程引擎已结束',
  failed: '编程引擎故障',
}

const PRESENTATION_LABELS = {
  starting: '启动中',
  idle: '空闲',
  running: '运行中',
  background: '后台任务',
  stopping: '停止中',
  closed: '已关闭',
  ended: '已结束',
  failed: '异常',
  unknown: '状态未知',
} as const

export type SessionPresentationState = keyof typeof PRESENTATION_LABELS

export interface SessionPresentation {
  state: SessionPresentationState
  label: string
  detail: string
  isObservedActive: boolean
  canInterrupt: boolean
  canClose: boolean
  canAbandon: boolean
  canControl: boolean
  lastKnownText: string
  reachability: ComputerReachability
}

export function formatSessionLastKnownStatus(
  status: SessionLastStatus,
  recordedAt: number | null,
): string {
  if (status === null) return '尚无执行状态'
  const label = LAST_STATUS_LABELS[status]
  return recordedAt === null
    ? `${label}（记录时间未知）`
    : `${label}（记录于 ${formatDateTime(recordedAt)}）`
}

function endedState(reason: SessionDesiredReason): SessionPresentationState {
  if (reason === 'abandon' || reason === 'computer_deleted') return 'ended'
  if (reason === 'close' || reason === 'agent_paused' || reason === 'task_lifecycle')
    return 'closed'
  return 'unknown'
}

function activeOnlineState(lastStatus: SessionLastStatus): SessionPresentationState {
  switch (lastStatus) {
    case null:
    case 'preparing':
      return 'starting'
    case 'idle':
      return 'idle'
    case 'turn_running':
      return 'running'
    case 'background_running':
      return 'background'
    case 'turn_error':
    case 'failed':
      return 'failed'
    case 'not_running':
      return 'ended'
    case 'ended':
      return 'closed'
  }
}

function reachabilityDetail(
  reachability: Exclude<ComputerReachability, 'online'>,
  lastKnownText: string,
): string {
  const label =
    reachability === 'offline'
      ? '电脑离线'
      : reachability === 'deleted'
        ? '电脑已删除'
        : '电脑可达性未知'
  return `${label} · 最后观测：${lastKnownText}`
}

function stateDetail(
  state: SessionPresentationState,
  lastStatus: SessionLastStatus,
  lastKnownText: string,
  desiredReason: SessionDesiredReason,
): string {
  if (state === 'unknown' && desiredReason === null)
    return `结束原因缺失 · 最后观测：${lastKnownText}`
  if (state === 'background' && lastStatus === 'background_running')
    return `回合已结束，后台任务仍在运行 · ${lastKnownText}`
  if (state === 'failed' && lastStatus === 'turn_error')
    return `上一轮失败，编程引擎仍可继续 · ${lastKnownText}`
  if (state === 'failed' && lastStatus === 'failed')
    return `编程引擎故障，下一条消息会重新启动 · ${lastKnownText}`
  if (state === 'ended' && lastStatus === 'not_running')
    return `编程引擎当前未运行，下一条消息会重新启动 · ${lastKnownText}`
  if (state === 'closed' && lastStatus === 'ended')
    return `编程引擎已结束，后续消息可重新启动 · ${lastKnownText}`
  if (state === 'starting' && lastStatus === 'preparing')
    return `编程引擎正在启动 · ${lastKnownText}`
  return lastKnownText
}

export function deriveSessionPresentation(input: {
  desiredState: SessionDesiredState
  desiredReason: SessionDesiredReason
  lastStatus: SessionLastStatus
  lastStatusAt: number | null
  reachability: ComputerReachability
}): SessionPresentation {
  const lastKnownText = formatSessionLastKnownStatus(input.lastStatus, input.lastStatusAt)
  const runtimeAbsent =
    input.lastStatus === 'not_running' ||
    input.lastStatus === 'ended' ||
    input.lastStatus === 'failed'

  let state: SessionPresentationState
  let detail: string
  if (input.desiredState === 'ended' && runtimeAbsent) {
    state = endedState(input.desiredReason)
    detail = stateDetail(state, input.lastStatus, lastKnownText, input.desiredReason)
  } else if (input.reachability !== 'online') {
    state = input.desiredState === 'ended' ? endedState(input.desiredReason) : 'unknown'
    detail = reachabilityDetail(input.reachability, lastKnownText)
  } else if (input.desiredState === 'ended') {
    state = 'stopping'
    detail = lastKnownText
  } else {
    state = activeOnlineState(input.lastStatus)
    detail = stateDetail(state, input.lastStatus, lastKnownText, input.desiredReason)
  }

  const canControl = input.reachability === 'online'
  return {
    state,
    label: PRESENTATION_LABELS[state],
    detail,
    isObservedActive:
      input.desiredState === 'active' &&
      input.reachability === 'online' &&
      (input.lastStatus === 'preparing' || input.lastStatus === 'turn_running'),
    canInterrupt:
      canControl &&
      input.desiredState === 'active' &&
      (state === 'running' || state === 'background'),
    canClose: input.desiredState === 'active',
    canAbandon: input.desiredReason !== 'abandon' && input.desiredReason !== 'computer_deleted',
    canControl,
    lastKnownText,
    reachability: input.reachability,
  }
}

export function getLatestSessionProjection<
  T extends {
    id: number
    agentId: number
    createdAt: number
    desiredState: SessionDesiredState
    lastStatus: SessionLastStatus
  },
>(sessions: T[], agentId: number): T | null {
  return (
    sessions
      .filter((session) => session.agentId === agentId)
      .toSorted((left, right) => right.createdAt - left.createdAt)[0] ?? null
  )
}

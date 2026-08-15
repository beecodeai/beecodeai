import type { SessionDesiredState, SessionLastStatus } from '@/lib/schemas/sessions.js'
import type { ComputerReachability } from '@/services/session-lifecycle.js'
import type { AgentState } from '@/utils/agent-state.js'
import { formatDateTime } from '@/utils/time-format.js'

const LAST_STATUS_LABELS: Record<NonNullable<SessionLastStatus>, string> = {
  not_running: '未运行',
  preparing: '准备中',
  idle: '空闲',
  turn_running: '执行中',
  ended: '最近结束',
  failed: '最近失败',
}

const REACHABILITY_LABELS: Record<ComputerReachability, string> = {
  online: '在线',
  offline: 'Computer 离线',
  deleted: 'Computer 已删除',
  unknown: 'Computer 可达性未知',
}

export interface SessionPresentation {
  badgeState: AgentState
  badgeLabel: string
  isObservedActive: boolean
  canInterrupt: boolean
  canClose: boolean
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

function deriveBadgeState(
  desiredState: SessionDesiredState,
  lastStatus: SessionLastStatus,
): AgentState {
  if (desiredState === 'ended') {
    if (lastStatus === 'ended') return 'ended'
    if (lastStatus === 'failed') return 'failed'
    return 'closing'
  }

  switch (lastStatus) {
    case 'preparing':
      return 'preparing'
    case 'idle':
      return 'idle'
    case 'turn_running':
      return 'turn-running'
    case 'ended':
      return 'ended'
    case 'failed':
      return 'failed'
    case 'not_running':
    case null:
      return 'not-running'
  }
}

export function deriveSessionPresentation(input: {
  desiredState: SessionDesiredState
  lastStatus: SessionLastStatus
  lastStatusAt: number | null
  reachability: ComputerReachability
}): SessionPresentation {
  const badgeState = deriveBadgeState(input.desiredState, input.lastStatus)
  const lastKnownText = formatSessionLastKnownStatus(input.lastStatus, input.lastStatusAt)
  const canControl = input.reachability === 'online'
  const hasActiveObservation =
    input.desiredState === 'active' &&
    (input.lastStatus === 'preparing' || input.lastStatus === 'turn_running')
  const isKnownUnreachable = input.reachability === 'offline' || input.reachability === 'deleted'

  return {
    badgeState,
    badgeLabel:
      input.reachability === 'online'
        ? lastKnownText
        : `${lastKnownText} · ${REACHABILITY_LABELS[input.reachability]}`,
    isObservedActive: hasActiveObservation && !isKnownUnreachable,
    canInterrupt:
      canControl && input.desiredState === 'active' && input.lastStatus === 'turn_running',
    canClose: canControl && input.desiredState === 'active',
    canControl,
    lastKnownText,
    reachability: input.reachability,
  }
}

export function shouldSubscribeSessionMessages(_session: {
  desiredState: SessionDesiredState
  lastStatus: SessionLastStatus
}): boolean {
  return true
}

export function canSubmitSessionEndMutation(desiredState: SessionDesiredState): boolean {
  return desiredState === 'active'
}

export function getLatestSessionProjection<
  T extends {
    id: string
    agentId: string
    createdAt: number
    desiredState: SessionDesiredState
    lastStatus: SessionLastStatus
  },
>(sessions: T[], agentId: string): T | null {
  return (
    sessions
      .filter((session) => session.agentId === agentId)
      .toSorted((left, right) => right.createdAt - left.createdAt)[0] ?? null
  )
}

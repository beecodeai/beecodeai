import type { SessionDesiredState, SessionLastStatus } from '@/lib/schemas/sessions.js'
import { formatDateTime } from '@/utils/time-format.js'

const LAST_STATUS_LABELS: Record<NonNullable<SessionLastStatus>, string> = {
  not_running: '未运行',
  preparing: '准备中',
  idle: '空闲',
  turn_running: '执行中',
  ended: '最近结束',
  failed: '最近失败',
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

import {
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleHelp,
  CircleMinus,
  CircleStop,
  LoaderCircle,
  type LucideIcon,
  Zap,
} from 'lucide-react'
import type { SessionPresentationState } from '@/services/session-presentation'

type SessionStateMotion = 'spin' | 'pulse' | 'breathe' | 'none'

interface SessionStateVisual {
  icon: LucideIcon
  label: string
  colorClassName: string
  motion: SessionStateMotion
}

export const SESSION_STATE_VISUALS: Record<SessionPresentationState, SessionStateVisual> = {
  starting: {
    icon: LoaderCircle,
    label: '启动中',
    colorClassName: 'text-[#0A84FF]',
    motion: 'spin',
  },
  idle: {
    icon: CircleDot,
    label: '空闲',
    colorClassName: 'text-[#0E7490]',
    motion: 'none',
  },
  running: {
    icon: Zap,
    label: '运行中',
    colorClassName: 'text-[#16A34A]',
    motion: 'pulse',
  },
  stopping: {
    icon: CircleStop,
    label: '停止中',
    colorClassName: 'text-[#D97706]',
    motion: 'breathe',
  },
  closed: {
    icon: CircleMinus,
    label: '已关闭',
    colorClassName: 'text-[#64748B]',
    motion: 'none',
  },
  ended: {
    icon: CircleCheck,
    label: '已结束',
    colorClassName: 'text-[#4F46E5]',
    motion: 'none',
  },
  failed: {
    icon: CircleAlert,
    label: '异常',
    colorClassName: 'text-[#DC2626]',
    motion: 'none',
  },
  unknown: {
    icon: CircleHelp,
    label: '状态未知',
    colorClassName: 'text-[#64748B]',
    motion: 'none',
  },
}

export const SESSION_STATE_SIZES = {
  sm: {
    iconClassName: 'size-[15px]',
    nameClassName: 'max-w-24 text-[12px]',
  },
  md: {
    iconClassName: 'size-4',
    nameClassName: 'max-w-32 text-[13px]',
  },
} as const

export function buildSessionStateLabel({
  state,
  name,
  detail,
}: {
  state: SessionPresentationState
  name: string
  detail?: string
}): string {
  const stateLabel = SESSION_STATE_VISUALS[state].label
  return detail ? `${name}：${stateLabel}：${detail}` : `${name}：${stateLabel}`
}

import type { LucideIcon } from 'lucide-react'
import { CircleAlert, CircleCheck, CircleHelp, CircleStop, CircleX, Zap } from 'lucide-react'
import type { SessionPresentationState } from '@/services/session-presentation'

type SessionStateMotion = 'breathe-shimmer' | 'breathe-slow' | 'none'

/** 自绘 SVG 图标（path data 多段用 " M" 分隔），用于 lucide 组件库没有对应形态的 V5 原样图标 */
export interface SessionStatePathIcon {
  kind: 'path'
  d: string
  viewBox: 16 | 24
  /** true 时使用填充模式渲染（默认描边） */
  fill?: boolean
}

interface SessionStateLucideIcon {
  kind: 'lucide'
  icon: LucideIcon
}

export type SessionStateIcon = SessionStatePathIcon | SessionStateLucideIcon

interface SessionStateVisual {
  icon: SessionStateIcon
  label: string
  colorClassName: string
  motion: SessionStateMotion
}

// V5 光芒线（启动中）：多段放射线条，viewBox 24 描边
const RAY_ICON_D =
  'M12 2v4m0 12v4 M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83 M2 12h4m12 0h4 M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83'
// V5 同心圆点（空闲）：viewBox 16 填充
const CONCENTRIC_DOT_D =
  'M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z M8 0a8 8 0 110 16A8 8 0 018 0zM1.5 8a6.5 6.5 0 1013 0 6.5 6.5 0 00-13 0z'
// 后台任务：与空闲完全相同的圆环几何，中心换成暂停符（两条竖线）。
const BACKGROUND_PAUSE_D =
  'M8 0a8 8 0 110 16A8 8 0 018 0zM1.5 8a6.5 6.5 0 1013 0 6.5 6.5 0 00-13 0z M5.7 5.95a.85.85 0 011.7 0v4.1a.85.85 0 01-1.7 0z M8.6 5.95a.85.85 0 011.7 0v4.1a.85.85 0 01-1.7 0z'

/**
 * 全部状态的视觉元数据（唯一权威来源）。task 卡片 / agent 按钮行 / session 详情头部通过 state 反查图标、颜色与动画。
 *
 * 规格（task 602 定稿 + 后台任务第 9 态，随代码维护）：下面的图标形态、色值与 motion 即状态表。
 * - 单档尺寸：图标 14px、名称 13px、名称 max-width 128px 截断、strokeWidth 1.8；
 * - 图标与名称沿同一水平中轴线居中，名称固定 line-height 14px（leading-none）；
 * - 动效：starting / running 为图标 breathe + 名称 shimmer，stopping 慢速 breathe，其余静止；halo / spin 已移除；
 * - prefers-reduced-motion 下禁用全部动效；aria-label 为「名称：状态：详情」。
 * 改色 / 改图标 / 改动效只改本文件与 index.css、session-state-indicator.tsx。
 */
export const SESSION_STATE_VISUALS: Record<SessionPresentationState, SessionStateVisual> = {
  starting: {
    icon: { kind: 'path', d: RAY_ICON_D, viewBox: 24 },
    label: '启动中',
    colorClassName: 'text-[#64D2FF]',
    motion: 'breathe-shimmer',
  },
  idle: {
    icon: { kind: 'path', d: CONCENTRIC_DOT_D, viewBox: 16, fill: true },
    label: '空闲',
    colorClassName: 'text-[#6FBFAF]',
    motion: 'none',
  },
  running: {
    icon: { kind: 'lucide', icon: Zap },
    label: '运行中',
    colorClassName: 'text-[#16A34A]',
    motion: 'breathe-shimmer',
  },
  background: {
    icon: { kind: 'path', d: BACKGROUND_PAUSE_D, viewBox: 16, fill: true },
    label: '后台任务',
    colorClassName: 'text-[#6FBFAF]',
    motion: 'none',
  },
  stopping: {
    icon: { kind: 'lucide', icon: CircleStop },
    label: '停止中',
    colorClassName: 'text-[#678D72]',
    motion: 'breathe-slow',
  },
  closed: {
    icon: { kind: 'lucide', icon: CircleCheck },
    label: '已关闭',
    colorClassName: 'text-[#8E8E93]',
    motion: 'none',
  },
  ended: {
    icon: { kind: 'lucide', icon: CircleX },
    label: '已结束',
    colorClassName: 'text-[#8E8E93]',
    motion: 'none',
  },
  failed: {
    icon: { kind: 'lucide', icon: CircleAlert },
    label: '异常',
    colorClassName: 'text-[#FF9500]',
    motion: 'none',
  },
  unknown: {
    icon: { kind: 'lucide', icon: CircleHelp },
    label: '状态未知',
    colorClassName: 'text-[#8B5CF6]',
    motion: 'none',
  },
}

/** 统一单档尺寸：图标 14px / 名称 13px 固定行高 14px / 截断 ≤128px */
export const SESSION_STATE_SIZE = {
  iconClassName: 'size-3.5',
  nameClassName: 'max-w-32 text-[13px] leading-[14px]',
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

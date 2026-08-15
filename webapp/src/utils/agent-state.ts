/**
 * AgentState — Agent/Session 统一状态类型
 *
 * 业务语义（指挥官视角）：
 *  - preparing: 准备中
 *  - opening: 打开中
 *  - idle: 空闲 / turn 完成等待下一个任务
 *  - turn-running: 正在执行（思考、读文件、写文件、跑命令、搜索...）
 *  - turn-error: 当前一轮结束但有异常（工具调用出错、模型问题等），可接受新 turn
 *  - closing: 关闭中
 *  - ended: 已完成
 *  - failed: Session 级别出错（SDK 子进程异常退出），终态
 *
 * 状态由后端 registry 管理，通过 session.updated 全局事件同步到前端。
 */

/** Agent/Session 统一状态枚举 */
export type AgentState =
  | 'not-running'
  | 'preparing'
  | 'opening'
  | 'idle'
  | 'turn-running'
  | 'turn-error'
  | 'closing'
  | 'ended'
  | 'failed'

/**
 * AgentState 对应的值数组（作为唯一源）。
 *
 * 用于 zod schema 等需要列举所有状态值的场景，避免散落多处字面量联合导致遗漏。
 * satisfies 校验确保每个元素都符合 AgentState 类型。
 */
export const AGENT_STATE_VALUES = [
  'not-running',
  'preparing',
  'opening',
  'idle',
  'turn-running',
  'turn-error',
  'closing',
  'ended',
  'failed',
] as const satisfies readonly AgentState[]

export interface AgentStateMeta {
  /** 颜色 hex（用于状态点 / 图标着色） */
  color: string
  /** 中文标签（用于 title / 无障碍） */
  label: string
  /** SVG path data（单一 path，viewBox 0 0 24 24） */
  icon: string
  /** 是否启用 breathe + shimmer 动画（仅活跃状态为 true） */
  isAnimated: boolean
  /** 是否使用填充模式（默认 false，使用描边模式） */
  useFill?: boolean
}

/** 全局色板常量 — 在 task-card 状态点 / agent 状态等处复用，避免颜色规则散落 */
export const RUNNING_COLOR = '#34c759' // 绿 — Agent 运行中
export const UNREAD_COLOR = '#007aff' // 蓝 — Task 未读

/** 全部状态的视觉元数据。task-card / list / agent-button-row 等组件通过 state 反查颜色和图标。 */
export const AGENT_STATE_META: Record<AgentState, AgentStateMeta> = {
  'not-running': {
    color: '#8e8e93',
    label: '未运行',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M9 12h6',
    isAnimated: false,
  },
  preparing: {
    color: '#64d2ff',
    label: '准备中',
    icon: 'M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83',
    isAnimated: true,
  },
  opening: {
    color: '#64d2ff',
    label: '打开中',
    icon: 'M12 2v4m0 12v4M4.93 4.93l2.83 2.83m8.48 8.48l2.83 2.83M2 12h4m12 0h4M4.93 19.07l2.83-2.83m8.48-8.48l2.83-2.83',
    isAnimated: true,
  },
  idle: {
    color: '#30b0c7',
    label: '空闲',
    icon: 'M8 9.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z M8 0a8 8 0 110 16A8 8 0 018 0zM1.5 8a6.5 6.5 0 1013 0 6.5 6.5 0 00-13 0z',
    isAnimated: false,
    useFill: true,
  },
  'turn-running': {
    color: RUNNING_COLOR,
    label: '运行中',
    icon: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z',
    isAnimated: true,
  },
  'turn-error': {
    color: '#ff9500',
    label: '错误',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M12 8v4 M12 16h.01',
    isAnimated: false,
  },
  closing: {
    color: '#8e8e93',
    label: '关闭中',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M15 9l-6 6 M9 9l6 6',
    isAnimated: false,
  },
  ended: {
    color: '#8e8e93',
    label: '已完成',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M9 12l2 2 4-4',
    isAnimated: false,
  },
  failed: {
    color: '#ff3b30',
    label: '异常',
    icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M12 8v4 M12 16h.01',
    isAnimated: false,
  },
}

/** 状态是否属于「活跃」（指挥官需要关注） */
export function isAgentActive(state: AgentState): boolean {
  return state === 'turn-running' || state === 'preparing' || state === 'opening'
}

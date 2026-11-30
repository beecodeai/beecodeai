/**
 * session/types — SessionRegistry 共享类型定义
 *
 * 从 registry.ts 拆分出的纯类型模块，供 registry / sink-factory / 外部模块共用。
 * 禁止导入 registry.ts（避免循环依赖）。
 */

import type { RuntimeSessionHandle } from '../runtime/interface'
import type { BriefingReminderKey } from '../services/briefing-due-reminder'
import type { FirstPromptContext } from '../services/event-first-prompt'
import type { ReplyReminderState } from '../services/reply-reminder'
import type { SessionStreamBuffer } from './buffer'
import type {
  MessageProjector,
  SessionTerminalFact,
  TurnEndedFact,
  TurnStartedFact,
} from './message-projector'
import type { SessionMessageReader, SessionMessageWriter } from './message-store/sqlite-store'
import type { QueuedTaskEvent, TurnQueue } from './turn-queue'

export type SessionCloseCause =
  | 'idle_timeout'
  | 'manual'
  /** 中断在适配器预算内无法收口，Session 按正常 close 结束（下一条消息自动恢复）。 */
  | 'interrupted'
  | 'task_lifecycle'
  | 'agent_paused'
  | 'resource_killed'
  | 'stalled'
  | 'daemon_shutdown'
  | 'computer_deleted'

export interface SessionCloseInfo {
  closeCause: SessionCloseCause
  status: SessionEntryStatus
  lastActiveAt: number
  lastTurnAt?: number
  lastRuntimeOutputAt: number
}

/**
 * 改这些状态取值（新增、改名、删除）时，同步检查测试里的对象字面量与
 * `deploy/test-values.jsonl` 的 `fullName` 标签：tests 不在 typecheck 范围，
 * 旧值不会让门禁变红。
 */
export type SessionEntryStatus =
  | 'preparing'
  | 'opening'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  /** 回合已结束，后台命令或后台子代理仍在跑。 */
  | 'background_running'
  | 'closing'

export type ProjectedSessionLifecycleEvent =
  | {
      type: 'result'
      sessionId: number
      taskId: number
      agentId: number
      seq: number
      data: unknown
    }
  | {
      type: 'TurnStarted'
      sessionId: number
      taskId: number
      agentId: number
      seq: number
      fact: TurnStartedFact
    }
  | {
      type: 'TurnEnded'
      sessionId: number
      taskId: number
      agentId: number
      seq: number
      fact: TurnEndedFact
    }
  | {
      type: 'SessionTerminated'
      sessionId: number
      taskId: number
      agentId: number
      seq: number
      fact: SessionTerminalFact
    }

export interface SessionEntry {
  sessionId: number
  agentId: number
  taskId: number
  /** Runtime 类型（用于 store 写入等场景，冗余 agents.runtimeType） */
  runtimeType: string
  /** True when execution and the sole message writer live in a managed Worker process. */
  managedWorker?: boolean
  /** Identifies the sole Worker allowed to commit facts for this active run. */
  workerInstanceId?: string
  /** Daemon 控制面；local 输出消费保留在 Handle 内部。 */
  session: RuntimeSessionHandle
  /**
   * Runtime 关闭请求的唯一 owner：失败收口（markSessionFailed）与正常关闭（performClose）
   * 共用同一次请求，后到者复用 promise，避免 worker 收到第二次 close 被 409 拒掉。
   */
  runtimeClose?: Promise<unknown>
  /** per-session 事件队列（存 QueuedTaskEvent = TaskEvent + source 标记） */
  turnQueue: TurnQueue<QueuedTaskEvent>
  buffer: SessionStreamBuffer
  /** 本 active run 的已提交消息投影器；历史起点不重放。 */
  projector?: MessageProjector
  /** The active local run's sole writable connection and its independent reader. */
  messageWriter?: SessionMessageWriter
  messageReader?: SessionMessageReader
  messageStorePath?: string
  /** 本 active run 已成功压缩次数；物化时从 store 重建，之后每投影到一条标记 +1。 */
  compactionCount?: number
  /** 会话生效的压缩阈值（百分比）；提醒阈值按它的 60%/80% 锚定。没有可生效阈值（Kimi、缺窗口的 runtime）时为 undefined，提醒回退 50%。 */
  contextCompactionPercent?: number
  /** 已登记「本轮结束后重置」；由 beecodeai session reset 写入，turn 边界消费后清除。 */
  resetRequested?: boolean
  status: SessionEntryStatus
  /** 主会话自己的 turn 是否在跑；与后台子代理活跃性分开记账。 */
  turnActive: boolean
  /** 是否有活跃后台子代理（只有 DSH 会置 true）；回合结束后仍有子代理时显示 background_running。 */
  subagentActive: boolean
  /** 是否有活跃后台命令（DSH job）；回合结束后仍有命令时显示 background_running。 */
  jobActive: boolean
  /** 'opening' 状态期间的 async 操作（供并发调用 await） */
  openingPromise?: Promise<void>
  /** First close owns the durable cause and cleanup; concurrent callers share this promise. */
  closePromise?: Promise<import('../resources/interface').ScopeCleanupOutcome | undefined>
  /** 本次 close 携带的诊断文案；worker close 失败时供 persistWorkerDeadTerminal 兜底写入（Task 43445）。 */
  closingNotice?: string
  /** 本次 close 的触发原因；worker close 失败时供 persistWorkerDeadTerminal 兜底写入。 */
  closingCause?: string
  /** 最近一次 turn 开始的时间戳 */
  lastTurnAt?: number
  /** 最近一次成功提交 RuntimeOutput raw 的时间戳（运行态活动水位） */
  lastRuntimeOutputAt: number
  /** 已成功提交的 RuntimeOutput 数，用于资源保护的输出速率计算 */
  runtimeOutputCount: number
  /** 任何活跃事件（RPC、touch）的最近时间戳，用于 idle TTL */
  lastActiveAt: number
  /** 本会话已取走的输入批次数；turn 结束后用来判断期间是否已开新 turn。 */
  batchesDrained: number
  replyReminder?: ReplyReminderState
  /** 上一次收口提醒的情况键：同一 state + 锚点不重复提醒。 */
  briefingReminder?: BriefingReminderKey
}

export interface SessionRegistryOptions {
  /** idle 自动关闭超时；未指定时从 env 读取；<=0 关闭 idle TTL */
  idleTimeoutMs?: number
  /** 测试可注入；默认 Date.now */
  now?: () => number
  /**
   * Session 死亡回调（SDK spawn 失败、consumer 抛错等）。
   * 由 DaemonRuntimeHost 注册，用于清理 DB 状态并广播。
   */
  onSessionDead?: (sessionId: number, error: { code: string; message: string }) => void
  /**
   * 运行中 turn 出错回调（如 Provider 返回 400、模型不支持图片等）。
   * 由 DaemonRuntimeHost 注册，用于把错误写进任务评论，避免用户只看到会话卡死。
   * 与 onSessionDead 互斥：onTurnError 是"turn 正常结束但结果错误"；
   * onSessionDead 是"consumer 抛异常 / session 不可用"。
   */
  onTurnError?: (sessionId: number, error: { code: string; message: string }) => void
  /**
   * Session 关闭回调（显式 close 或 idle 超时关闭时触发）。
   * 由 DaemonRuntimeHost 注册，用于设置 endedAt 并广播。
   * 与 onSessionDead 互斥：SDK 死亡走 onSessionDead，正常关闭走 onSessionClosed。
   */
  onSessionClosed?: (sessionId: number, info: SessionCloseInfo) => void
  /**
   * 状态变更回调（任何 registry 状态转换时触发）。
   * 由 DaemonRuntimeHost 注册，用于派生 status 广播 session.updated。
   */
  onStatusChange?: (sessionId: number, newStatus: SessionEntryStatus) => void
}

export interface OpenSessionArgs {
  sessionId: number
  runtimeSession?: import('../runtime/interface').IRuntimeSession
  runtimeType?: string
  agentId: number
  taskId: number
  firstPromptContext?: FirstPromptContext
}

/**
 * 会话是否有开展中的工作：回合、后台子代理、后台命令。
 *
 * 生命周期判定（空闲回收、停滞检测、收口触发）用它，
 * 不要用展示状态：turn_error 时仍可能有后台工作在跑。
 */
export function hasActiveWork(
  entry: Pick<SessionEntry, 'turnActive' | 'subagentActive' | 'jobActive'>,
): boolean {
  return entry.turnActive || entry.subagentActive || entry.jobActive
}

export interface OpenWorkerSessionArgs {
  sessionId: number
  runtimeSession: RuntimeSessionHandle
  runtimeType: string
  messageStorePath: string
  workerInstanceId?: string
  agentId: number
  taskId: number
}

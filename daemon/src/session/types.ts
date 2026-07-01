/**
 * session/types — SessionRegistry 共享类型定义
 *
 * 从 registry.ts 拆分出的纯类型模块，供 registry / sink-factory / 外部模块共用。
 * 禁止导入 registry.ts（避免循环依赖）。
 */

import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { TaskEvent } from '../schemas/task-events'
import type { FirstPromptContext } from '../services/event-formatter'
import type { SessionStreamBuffer, SessionStreamBufferManagerOptions } from './buffer'
import type { LongLivedSession, QueryFactory } from './sdk-adapter'
import type { QueuedTaskEvent, TurnQueue } from './turn-queue'

export type SessionEntryStatus =
  | 'preparing'
  | 'opening'
  | 'idle'
  | 'turn-running'
  | 'turn-error'
  | 'closing'

export interface SessionEntry {
  sessionId: string
  agentId: string
  taskId: string
  session: LongLivedSession
  /** per-session 事件队列（存 QueuedTaskEvent = TaskEvent + source 标记） */
  turnQueue: TurnQueue<QueuedTaskEvent>
  buffer: SessionStreamBuffer
  status: SessionEntryStatus
  /** 'opening' 状态期间的 async 操作（供并发调用 await） */
  openingPromise?: Promise<void>
  /** 最近一次 turn 开始的时间戳 */
  lastTurnAt?: number
  /** 任何活跃事件（RPC、touch）的最近时间戳，用于 idle TTL */
  lastActiveAt: number
}

export interface SessionRegistryOptions {
  /** SessionStreamBuffer 的截断策略 */
  buffer?: SessionStreamBufferManagerOptions
  /** idle 自动关闭超时；未指定时从 env 读取；<=0 关闭 idle TTL */
  idleTimeoutMs?: number
  /** 测试可注入；默认 Date.now */
  now?: () => number
  /**
   * Session 死亡回调（SDK spawn 失败、consumer 抛错等）。
   * 由上层（server.ts）注册，用于清理 DB 状态并广播。
   */
  onSessionDead?: (sessionId: string, error: { code: string; message: string }) => void
  /**
   * Session 关闭回调（显式 close 或 idle 超时关闭时触发）。
   * 由上层（server.ts）注册，用于设置 ended_at 并广播。
   * 与 onSessionDead 互斥：SDK 死亡走 onSessionDead，正常关闭走 onSessionClosed。
   */
  onSessionClosed?: (sessionId: string) => void
  /**
   * 状态变更回调（任何 registry 状态转换时触发）。
   * 由上层（server.ts）注册，用于派生 status 广播 session.updated。
   */
  onStatusChange?: (sessionId: string, newStatus: SessionEntryStatus) => void
}

export interface OpenSessionArgs {
  sessionId: string
  options?: Options
  runtimeSession?: import('../runtime/interface').IRuntimeSession
  runtimeType?: string
  prompt?: AsyncIterable<SDKUserMessage>
  agentId?: string
  taskId?: string
  firstPromptContext?: FirstPromptContext
  initialEvents?: TaskEvent[]
  queryFactory?: QueryFactory
}

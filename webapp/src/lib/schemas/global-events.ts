/**
 * GlobalStreamEvent — v4.3 全局通知事件类型
 *
 * 全局通知（无序列号，不可恢复）：
 *  - task.created: 新 task 创建
 *  - session.created: 新 session 创建
 *  - session.updated: session 任何字段变化（status/opened/lastReadCommentId 等）
 *
 * 客户端丢失通知后通过拉快照恢复（task.list / session.list）。
 */

import type { SessionRow } from './sessions'
import type { TaskResponse } from './tasks-rest'

/** task.created 全局通知 payload */
export interface TaskCreatedGlobalEvent {
  type: 'task.created'
  task: TaskResponse
}

/** task.updated 全局通知 payload（title/description/recurring 等元数据变更） */
export interface TaskUpdatedGlobalEvent {
  type: 'task.updated'
  task: TaskResponse
}

/** session.created 全局通知 payload */
export interface SessionCreatedGlobalEvent {
  type: 'session.created'
  /** Server 的 SessionRowOut 字段（snake_case），由消费方转换 */
  session: SessionRow
}

/** session.updated 全局通知 payload */
export interface SessionUpdatedGlobalEvent {
  type: 'session.updated'
  session: SessionRow
}

/** v4.3 GlobalStreamEvent 联合类型 */
export type GlobalStreamEvent =
  | TaskCreatedGlobalEvent
  | TaskUpdatedGlobalEvent
  | SessionCreatedGlobalEvent
  | SessionUpdatedGlobalEvent

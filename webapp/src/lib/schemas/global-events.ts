/**
 * GlobalStreamEvent — 全局缓存失效提示
 *
 * 全局通知（无序列号，不可恢复）：
 *  - task.created: 新 task 创建
 *  - session.created: 新 session 创建
 *  - session.updated: session 任何字段变化（status/opened/lastReadCommentId 等）
 *
 * payload 只携带定位对象所需的 ID，权威数据由客户端重新读取。
 */

/** task.created 全局通知 payload */
export interface TaskCreatedGlobalEvent {
  type: 'task.created'
  taskId: number
}

/** task.updated 全局通知 payload（title/description/recurring 等元数据变更） */
export interface TaskUpdatedGlobalEvent {
  type: 'task.updated'
  taskId: number
}

/** session.created 全局通知 payload */
export interface SessionCreatedGlobalEvent {
  type: 'session.created'
  sessionId: number
  taskId: number
}

/** session.updated 全局通知 payload */
export interface SessionUpdatedGlobalEvent {
  type: 'session.updated'
  sessionId: number
  taskId: number
}

export interface ComputerUpdatedGlobalEvent {
  type: 'computer.updated'
  computerId: number
}

/** v4.3 GlobalStreamEvent 联合类型 */
export type GlobalStreamEvent =
  | TaskCreatedGlobalEvent
  | TaskUpdatedGlobalEvent
  | SessionCreatedGlobalEvent
  | SessionUpdatedGlobalEvent
  | ComputerUpdatedGlobalEvent

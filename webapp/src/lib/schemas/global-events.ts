/**
 * GlobalStreamEvent — 全局缓存失效提示
 *
 * 全局通知（无序列号，不可恢复）：
 *  - task.created / task.updated: task 变更
 *  - session.created / session.updated: session 变更
 *  - repo.updated: 代码库变更（含删除——客户端取不到时移除该库）
 *  - computer.updated: 电脑可达性或删除
 *
 * payload 携带定位对象的 ID，以及服务端判权用的归属 ID（teamId / repoId / ownerUserId）。
 * 客户端只用定位字段刷新；归属字段由服务端在投递前使用，客户端忽略即可。
 */

/** task.created 全局通知 payload */
export interface TaskCreatedGlobalEvent {
  type: 'task.created'
  taskId: number
  teamId: number
  repoId: number
}

/** task.updated 全局通知 payload（title/description/recurring 等元数据变更） */
export interface TaskUpdatedGlobalEvent {
  type: 'task.updated'
  taskId: number
  teamId: number
  repoId: number
}

/** session.created 全局通知 payload */
export interface SessionCreatedGlobalEvent {
  type: 'session.created'
  sessionId: number
  taskId: number
  teamId: number
  ownerUserId: number
  repoId: number
}

/** session.updated 全局通知 payload */
export interface SessionUpdatedGlobalEvent {
  type: 'session.updated'
  sessionId: number
  taskId: number
  teamId: number
  ownerUserId: number
  repoId: number
}

/** repo.updated 全局通知 payload：新建/修改/置顶/归档/删除都发这一种 */
export interface RepoUpdatedGlobalEvent {
  type: 'repo.updated'
  repoId: number
  teamId: number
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
  | RepoUpdatedGlobalEvent
  | ComputerUpdatedGlobalEvent

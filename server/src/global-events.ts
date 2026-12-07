import { logCatch } from './log-catch.js'

export type GlobalEvent =
  | { type: 'task.created' | 'task.updated'; taskId: number; teamId: number; repoId: number }
  | {
      type: 'session.created' | 'session.updated'
      sessionId: number
      taskId: number
      teamId: number
      ownerUserId: number
      repoId: number
    }
  | { type: 'repo.updated'; repoId: number; teamId: number }
  | { type: 'computer.updated'; computerId: number }

/**
 * 全局事件 = 客户端缓存失效提示，同时携带服务端判权所需的归属 ID（teamId / repoId / ownerUserId）。
 *
 * 归属字段随帧发出：它们都是 ID，接收人本来就能读对应资源，不额外扩大信息面。
 * 投递判定见 global-event-visibility.ts。
 */
export class GlobalEventPublisher {
  private readonly listeners = new Set<(event: GlobalEvent) => void>()
  subscribe(listener: (event: GlobalEvent) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  publish(event: GlobalEvent) {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        // 已提交的投影不受影响；监听器自己的异常只影响该订阅方，不能中断其它订阅方。
        logCatch('events.globalListener', error)
      }
    }
  }
}

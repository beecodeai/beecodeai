/**
 * 订阅注册表 — 集中追踪所有 task/session 订阅状态，用于断联恢复。
 *
 * 每次成功 subscribe 后调 register*；
 * 每次 unsubscribe 或终态时调 unregister*；
 * WS 重连时从 registry 派生完整订阅清单，重新发 RPC。
 *
 * 设计要点：
 *  - task 维度记录 lastEventId（精确增量重放）
 *  - session 维度只记录 id（增量起点用 sessionStore 本地记录的 lastSeq 续订）
 *  - updateTaskLastEventId 只增不减（防止旧事件覆盖新游标）
 */

export interface TaskSubscription {
  taskId: string
  lastEventId: number
}

class SubscriptionRegistry {
  private tasks = new Map<string, number>() // taskId → lastEventId
  private sessions = new Set<string>()

  registerTask(taskId: string, lastEventId: number): void {
    this.tasks.set(taskId, lastEventId)
  }

  /**
   * 更新某个 task 的 lastEventId 游标。
   * 仅当新值大于当前值才更新（只增不减），且仅对已注册的 task 生效。
   */
  updateTaskLastEventId(taskId: string, lastEventId: number): void {
    if (!this.tasks.has(taskId)) return
    const current = this.tasks.get(taskId) ?? 0
    if (lastEventId > current) {
      this.tasks.set(taskId, lastEventId)
    }
  }

  unregisterTask(taskId: string): void {
    this.tasks.delete(taskId)
  }

  registerSession(sessionId: string): void {
    this.sessions.add(sessionId)
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  getTaskSubscriptions(): TaskSubscription[] {
    return Array.from(this.tasks.entries()).map(([taskId, lastEventId]) => ({
      taskId,
      lastEventId,
    }))
  }

  getSessionSubscriptions(): string[] {
    return Array.from(this.sessions)
  }

  hasTask(taskId: string): boolean {
    return this.tasks.has(taskId)
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  clear(): void {
    this.tasks.clear()
    this.sessions.clear()
  }
}

export const subscriptionRegistry = new SubscriptionRegistry()

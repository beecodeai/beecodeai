/**
 * TaskSweep 观测快照单例访问
 *
 * 与 resource-monitor-singleton 同模式：
 * daemon.ts 创建 TaskSweep 时 set，资源 handler 通过 get 读取。
 */

import type { TaskCleanupStatus } from '../services/task-sweep'

type TaskCleanupStatusProvider = () => TaskCleanupStatus

let provider: TaskCleanupStatusProvider | null = null

export function setTaskCleanupStatusProvider(next: TaskCleanupStatusProvider | null): void {
  provider = next
}

export function getTaskCleanupStatus(): TaskCleanupStatus | null {
  return provider ? provider() : null
}

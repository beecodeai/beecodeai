/**
 * SessionRegistry 全局单例
 *
 * 作用：为需要查询或管理受管 Runtime 的 Daemon 内部组件提供同一 Registry。
 * Task 业务事件只写入投影并广播；它们不通过本单例启动、停止或投递 Runtime。
 *
 * 设计参考 db/database.ts 的 getDatabase() 模式：
 *  - DaemonRuntimeHost 构造时调 initRegistry(opts) 创建实例
 *  - 其他地方调 getRegistry() 获取
 *  - 测试用 resetRegistry() 重置
 */

import type { SessionRegistryOptions } from './registry'
import { SessionRegistry } from './registry'

let _instance: SessionRegistry | null = null

/**
 * DaemonRuntimeHost 构造时调用，传入配置（onSessionDead、idleTimeoutMs 等）。
 * 幂等：如果已有实例，直接返回（支持 server 重启场景）。
 */
export function initRegistry(opts: SessionRegistryOptions = {}): SessionRegistry {
  if (_instance) return _instance
  _instance = new SessionRegistry(opts)
  return _instance
}

/** 任何地方都能调用获取单例 */
export function getRegistry(): SessionRegistry {
  if (!_instance) {
    throw new Error('Registry not initialized. Call initRegistry() first.')
  }
  return _instance
}

/** 测试用：重置实例 */
export function resetRegistry(): void {
  _instance = null
}

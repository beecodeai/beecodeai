/**
 * ResourceMonitor 单例访问
 *
 * 与 resource-guard-singleton 同模式：
 * server.ts 在初始化时 set，handler 通过 get 访问。
 */

import type { ResourceMonitor } from './resource-monitor'

let instance: ResourceMonitor | null = null

export function setResourceMonitor(monitor: ResourceMonitor): void {
  instance = monitor
}

export function getResourceMonitor(): ResourceMonitor | null {
  return instance
}

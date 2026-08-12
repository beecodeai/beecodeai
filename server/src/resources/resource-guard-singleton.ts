/**
 * ResourceGuard 单例 — 全局资源管控实例
 *
 * daemon 启动时自动探测 /proc/self/cgroup 定位 delegated root，
 * 后续通过 getResourceGuard() 获取已初始化的实例。
 */

import { readFileSync } from 'node:fs'
import { ResourceGuard } from './resource-guard'
import { detectDelegatedRoot } from './utils'

let instance: ResourceGuard | null = null

/** 获取已初始化的 ResourceGuard 单例 */
export function getResourceGuard(): ResourceGuard {
  if (!instance) {
    instance = createDefaultGuard()
  }
  return instance
}

/** 注入 ResourceGuard 实例（测试/启动时调用） */
export function setResourceGuard(guard: ResourceGuard): void {
  instance = guard
}

/** 测试清理 */
export function resetResourceGuard(): void {
  instance = null
}

/** 使用 /proc/self/cgroup 自动探测并创建默认 ResourceGuard */
function createDefaultGuard(): ResourceGuard {
  try {
    const cgroupContent = readFileSync('/proc/self/cgroup', 'utf-8').trim()
    // 格式: 0::/system.slice/beecodeai-daemon-v6.service/daemon
    const match = cgroupContent.match(/^0::(.+)$/m)
    if (!match) {
      return new ResourceGuard('/sys/fs/cgroup')
    }
    const cgroupPath = match[1]
    const delegatedRoot = detectDelegatedRoot(cgroupPath)
    return new ResourceGuard(delegatedRoot)
  } catch {
    return new ResourceGuard('/sys/fs/cgroup')
  }
}

/**
 * cgroup 文件系统工具函数
 *
 * 纯函数，不依赖文件系统 IO（路径拼接、解析、格式化）。
 * 文件 IO 操作在 cgroup-scope.ts 和 resource-guard.ts 中。
 */

import type { IoStatEntry } from './interface'

/** 我们需要的 cgroup 控制器列表 */
const REQUIRED_CONTROLLERS = ['cpu', 'io', 'memory', 'pids'] as const

/**
 * 将 session ID 转为安全的 cgroup 目录名。
 *
 * cgroup 目录名只允许字母数字、连字符、下划线。
 * 将其他字符替换为 '-'。
 */
export function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, '-')
}

/**
 * 探测 delegated root 路径。
 *
 * 如果 basename 是 'daemon'（DelegateSubgroup 配置），
 * 返回 parent 作为 delegated root；否则返回自身。
 *
 * @param cgroupPath — /proc/self/cgroup 中的路径（如 /system.slice/beecodeai-daemon-v4.service/daemon）
 * @returns 文件系统上的 delegated root 绝对路径
 */
export function detectDelegatedRoot(cgroupPath: string): string {
  const parts = cgroupPath.split('/').filter(Boolean)
  if (parts.length > 0 && parts[parts.length - 1] === 'daemon') {
    // DelegateSubgroup=daemon → delegated root 是 parent
    return `/sys/fs/cgroup/${parts.slice(0, -1).join('/')}`
  }
  return `/sys/fs/cgroup/${parts.join('/')}`
}

/**
 * 生成 subtree_control 写入值。
 *
 * 从 available controllers 中筛选出我们需要的，格式化为 "+cpu +io +memory +pids"。
 *
 * @param availableControllers — cgroup.controllers 文件内容（空格分隔的控制器名）
 * @returns subtree_control 写入字符串；无可用控制器时返回空字符串
 */
export function enableSubtreeControl(availableControllers: string): string {
  const available = new Set(availableControllers.trim().split(/\s+/))
  return REQUIRED_CONTROLLERS.filter((c) => available.has(c))
    .map((c) => `+${c}`)
    .join(' ')
}

/**
 * 解析 cpu.stat 文件内容。
 */
export function parseCpuStat(content: string): {
  usageUsec: number
  throttledUsec: number
  nrThrottled: number
} {
  let usageUsec = 0
  let throttledUsec = 0
  let nrThrottled = 0
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const spaceIdx = trimmed.indexOf(' ')
    if (spaceIdx < 0) continue
    const key = trimmed.slice(0, spaceIdx)
    const value = parseInt(trimmed.slice(spaceIdx + 1), 10)
    if (Number.isNaN(value)) continue
    switch (key) {
      case 'usage_usec':
        usageUsec = value
        break
      case 'throttled_usec':
        throttledUsec = value
        break
      case 'nr_throttled':
        nrThrottled = value
        break
    }
  }
  return { usageUsec, throttledUsec, nrThrottled }
}

/**
 * 解析 memory.current 值（单行整数）。
 */
export function parseMemoryCurrent(content: string): number {
  return parseInt(content.trim(), 10) || 0
}

/**
 * 解析 pids.current 值（单行整数）。
 */
export function parsePidsCurrent(content: string): number {
  return parseInt(content.trim(), 10) || 0
}

/**
 * 解析 io.stat 文件内容。
 *
 * 格式: `<major>:<minor> rbytes=N wbytes=N rios=N wios=N dbytes=N dios=N`
 */
export function parseIoStat(content: string): IoStatEntry[] {
  const entries: IoStatEntry[] = []
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const spaceIdx = trimmed.indexOf(' ')
    if (spaceIdx < 0) continue
    const device = trimmed.slice(0, spaceIdx)
    // device 格式: major:minor
    if (!/^\d+:\d+$/.test(device)) continue

    const fields = trimmed.slice(spaceIdx + 1)
    const entry: IoStatEntry = { device, rbytes: 0, wbytes: 0, rios: 0, wios: 0 }
    for (const field of fields.split(/\s+/)) {
      const eqIdx = field.indexOf('=')
      if (eqIdx < 0) continue
      const key = field.slice(0, eqIdx)
      const value = parseInt(field.slice(eqIdx + 1), 10)
      if (Number.isNaN(value)) continue
      switch (key) {
        case 'rbytes':
          entry.rbytes = value
          break
        case 'wbytes':
          entry.wbytes = value
          break
        case 'rios':
          entry.rios = value
          break
        case 'wios':
          entry.wios = value
          break
      }
    }
    entries.push(entry)
  }
  return entries
}

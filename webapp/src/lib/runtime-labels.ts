/**
 * Runtime Type → 显示名称工具函数
 *
 * runtime 元数据由 Server 的 Computer runtime_info API 下发。
 * 本模块仅提供纯函数，不维护硬编码映射表。
 */

import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'

/** 获取 runtime 显示名称，未提供 runtimeInfos 或未知类型返回原值 */
export function getRuntimeLabel(runtimeType: string, runtimeInfos?: RuntimeInfo[]): string {
  if (!runtimeInfos) return runtimeType
  return runtimeInfos.find((r) => r.type === runtimeType)?.name ?? runtimeType
}

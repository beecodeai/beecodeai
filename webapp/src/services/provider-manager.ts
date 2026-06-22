/**
 * Provider 管理模块 — 模型查询工具函数
 *
 * 纯函数模块，不维护内存状态。
 */
import type { ProviderConfig } from '@/services/provider-store.js'

/**
 * 从 providers 列表中查找指定 provider 的 ANTHROPIC_MODEL。
 */
export function getProviderModel(
  providerId: string,
  providers: ProviderConfig[],
): string | undefined {
  const provider = providers.find((p) => p.id === providerId)
  return provider?.env?.ANTHROPIC_MODEL
}

import type { ManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'

export const EXTERNAL_RUNTIME_TYPE = 'external' as const
export type AgentRuntimeType = ManagedRuntimeType | typeof EXTERNAL_RUNTIME_TYPE
export const AGENT_RUNTIME_TYPES = [...MANAGED_RUNTIME_TYPES, EXTERNAL_RUNTIME_TYPE] as const

export function isExternalAgent(
  agent: { runtimeType?: string | null } | null | undefined,
): boolean {
  return agent?.runtimeType === EXTERNAL_RUNTIME_TYPE
}

export function validateExternalAgentConfig(agent: {
  runtimeType?: string | null
  message_delivery_script?: string | null
}): { path: 'message_delivery_script'; message: string } | null {
  const script = agent.message_delivery_script?.trim() ?? ''
  if (isExternalAgent(agent) && !script) {
    return {
      path: 'message_delivery_script',
      message: '外部 Agent 必须填写消息投递脚本',
    }
  }
  if (!isExternalAgent(agent) && script) {
    return {
      path: 'message_delivery_script',
      message: '只有外部 Agent 可以配置消息投递脚本',
    }
  }
  return null
}

export function validateExternalAgentUpdate(
  agent: { runtimeType?: string | null },
  updates: {
    providerId?: string
    builtinModel?: string
    message_delivery_script?: string
  },
): string | null {
  if (updates.message_delivery_script !== undefined) {
    if (!isExternalAgent(agent)) return '只有外部 Agent 可以配置消息投递脚本'
    if (!updates.message_delivery_script.trim()) return '外部 Agent 必须填写消息投递脚本'
  }
  if (
    isExternalAgent(agent) &&
    ((updates.providerId !== undefined && updates.providerId !== '') ||
      (updates.builtinModel !== undefined && updates.builtinModel !== ''))
  ) {
    return '外部 Agent 不能配置 Provider 或内置模型'
  }
  return null
}

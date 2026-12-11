/**
 * 首跑判据：账号还没有任何智能体、数据已加载且不是只读账号。
 *
 * 只看助手：有任务也允许出现（删掉最后一个助手的老用户需要重新配）；
 * 不看任务/代码库/电脑：这三样不该决定要不要配置引擎，也避免加载顺序造成误判。
 */
export interface FirstRunInput {
  agentsLoaded: boolean
  agentsError: string | null
  providersLoaded: boolean
  providersError: string | null
  readOnly: boolean
  agentCount: number
  providerCount: number
}

export function shouldShowOnboarding(input: FirstRunInput): boolean {
  return (
    input.agentsLoaded &&
    input.agentsError === null &&
    input.providersLoaded &&
    input.providersError === null &&
    !input.readOnly &&
    input.agentCount === 0 &&
    input.providerCount === 0
  )
}

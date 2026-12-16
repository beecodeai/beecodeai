import { type HandlerCtx, RpcError } from './rpc.js'

export interface AgentModelSelection {
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: string | null
  reasoningEffort: string | null
}

export interface AgentModelConfig {
  providerId: number | null
  builtinModel: string | null
  modelId: string | null
  modelApi: string | null
}

/**
 * 普通 Agent 不能借创建/修改智能体切换模型配置：
 * 运行时会把所选模型配置的 Key 下发到引擎环境，等于绕过模型配置的读取限制。
 * 创建时只能沿用自己当前的模型配置；特权执行者与用户不受限。
 */
export function assertOrdinaryAgentMayUseModelSelection(
  ctx: HandlerCtx,
  actor: { privileged?: boolean; userId: number },
  selection: AgentModelSelection,
  ownAgent: AgentModelConfig | undefined,
): void {
  if (!ctx.agentPrincipal || actor.privileged === true) return
  if (!ownAgent)
    throw new RpcError('ObjectNotFound', '对象不存在', {
      objectType: 'agent',
      objectId: String(ctx.agentPrincipal.agentId),
    })
  const providerId = (value: number | null | undefined) =>
    value === null || value === undefined ? null : Number(value)
  const same =
    providerId(ownAgent.providerId) === providerId(selection.providerId) &&
    ownAgent.builtinModel === selection.builtinModel &&
    (ownAgent.modelId ?? null) === (selection.modelId ?? null) &&
    (ownAgent.modelApi ?? null) === (selection.modelApi ?? null)
  if (!same) throw new RpcError('PermissionDenied', '普通智能体创建智能体时只能使用自己的模型配置')
}

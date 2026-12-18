/**
 * Agent 模型选择归一：把 Antigravity 内置模型/推理强度与既有 provider/builtin 规则
 * 收拢到一处，agent/create 与 agent/update 共用。
 */
import { type ModelApi, ModelApiSchema } from './model-config.js'

export interface ModelSelection {
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: ModelApi | null
  reasoningEffort: string | null
}

export interface CreateAgentModelSelectionInput {
  providerId: number | null | undefined
  runtimeType: string
  builtinModel?: string | undefined
  modelId?: string | null | undefined
  modelApi?: ModelApi | null | undefined
  reasoningEffort?: string | null | undefined
}

export interface CurrentAgentModelSelection {
  providerId: number | null
  runtimeType: string
  builtinModel: string
  modelId: string | null
  modelApi: string | null
  reasoningEffort: string | null
}

export interface UpdateAgentModelSelectionInput {
  providerId?: number | null | undefined
  builtinModel?: string | undefined
  modelId?: string | null | undefined
  modelApi?: ModelApi | null | undefined
  reasoningEffort?: string | null | undefined
}

/** Antigravity 内置模式：空串/纯空白归一为默认 null；其他值保留。 */
function normalizeAntigravityReasoningEffort(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value
}

export function buildCreateModelSelection(input: CreateAgentModelSelectionInput): ModelSelection {
  const providerId = input.providerId ?? null
  const builtinModel = providerId === null ? (input.builtinModel ?? '') : ''
  const isAntigravityBuiltin = providerId === null && input.runtimeType === 'antigravity'
  return {
    providerId,
    builtinModel,
    modelId: providerId !== null ? (input.modelId ?? null) : null,
    modelApi: providerId !== null ? (input.modelApi ?? null) : null,
    reasoningEffort:
      providerId !== null
        ? (input.reasoningEffort ?? null)
        : isAntigravityBuiltin && builtinModel !== ''
          ? normalizeAntigravityReasoningEffort(input.reasoningEffort)
          : null,
  }
}

export function buildUpdateModelSelection(
  current: CurrentAgentModelSelection,
  patch: UpdateAgentModelSelectionInput,
): ModelSelection {
  const providerId = patch.providerId === undefined ? current.providerId : patch.providerId
  const currentModelApi = current.modelApi === null ? null : ModelApiSchema.parse(current.modelApi)
  const builtinModel = providerId === null ? (patch.builtinModel ?? current.builtinModel) : ''
  const isAntigravityBuiltin = providerId === null && current.runtimeType === 'antigravity'
  let reasoningEffort: string | null
  if (providerId !== null) {
    reasoningEffort =
      patch.reasoningEffort === undefined ? current.reasoningEffort : patch.reasoningEffort
  } else if (isAntigravityBuiltin) {
    const modelChanged =
      patch.builtinModel !== undefined && patch.builtinModel !== (current.builtinModel ?? '')
    const rawEffort =
      patch.reasoningEffort === undefined
        ? modelChanged
          ? null
          : current.reasoningEffort
        : patch.reasoningEffort
    reasoningEffort = builtinModel === '' ? null : normalizeAntigravityReasoningEffort(rawEffort)
  } else {
    reasoningEffort = null
  }
  return {
    providerId,
    builtinModel,
    modelId:
      providerId === null ? null : patch.modelId === undefined ? current.modelId : patch.modelId,
    modelApi:
      providerId === null ? null : patch.modelApi === undefined ? currentModelApi : patch.modelApi,
    reasoningEffort,
  }
}

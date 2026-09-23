import type { SessionMaterialization } from './session-prepare'

export interface RuntimeModelConfig {
  providerEnv: Record<string, string>
  modelApi?: 'anthropic.messages' | 'openai.chat' | 'openai.responses'
  modelProviderId?: number
  /** 改写为观测网关前的原始 Base URL；host/path 敏感判定必须用它。 */
  originalBaseUrl?: string
  reasoningEffort?: string
  toolsMode?: 'native' | 'ptc'
}

export function resolveRuntimeModelConfig(
  materialization: SessionMaterialization,
): RuntimeModelConfig {
  const provider = materialization.provider
  const toolsMode = materialization.context.agent.toolsMode ?? undefined
  if (!provider) {
    const builtinModel = materialization.context.agent.builtinModel
    return {
      providerEnv: builtinModel ? { CODEBUDDY_MODEL: builtinModel } : {},
      reasoningEffort: materialization.context.agent.reasoningEffort ?? undefined,
      ...(toolsMode === undefined ? {} : { toolsMode }),
    }
  }

  const model = provider.modelId ?? undefined
  if (provider.modelApi === 'anthropic.messages') {
    return {
      providerEnv: {
        ANTHROPIC_AUTH_TOKEN: provider.apiKey,
        ANTHROPIC_BASE_URL: provider.baseUrl,
        ...(model ? { ANTHROPIC_MODEL: model } : {}),
      },
      modelApi: provider.modelApi,
      modelProviderId: provider.providerId,
      originalBaseUrl: provider.baseUrl,
      reasoningEffort: provider.reasoningEffort ?? undefined,
      ...(toolsMode === undefined ? {} : { toolsMode }),
    }
  }

  return {
    providerEnv: {
      OPENAI_API_KEY: provider.apiKey,
      OPENAI_BASE_URL: provider.baseUrl,
      ...(model ? { OPENAI_MODEL: model } : {}),
      ...(provider.reasoningEffort
        ? { OPENAI_MODEL_REASONING_EFFORT: provider.reasoningEffort }
        : {}),
    },
    modelApi: provider.modelApi,
    modelProviderId: provider.providerId,
    originalBaseUrl: provider.baseUrl,
    reasoningEffort: provider.reasoningEffort ?? undefined,
    ...(toolsMode === undefined ? {} : { toolsMode }),
  }
}

import type { SessionMaterialization } from './session-prepare'

export interface RuntimeModelConfig {
  providerEnv: Record<string, string>
  modelApi?: 'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'google.generative-ai'
  modelProviderId?: number
  /** Antigravity 内置模式选中的具体模型家族；空/缺省表示默认模型。 */
  builtinModel?: string
  /** 改写为观测网关前的原始 Base URL；host/path 敏感判定必须用它。 */
  originalBaseUrl?: string
  reasoningEffort?: string
  toolsMode?: 'native' | 'ptc' | 'codemode'
}

export function resolveRuntimeModelConfig(
  materialization: SessionMaterialization,
): RuntimeModelConfig {
  const provider = materialization.provider
  const toolsMode = materialization.context.agent.toolsMode ?? undefined
  if (!provider) {
    // Builtin mode: the engine uses its own login/default model. Provider overrides
    // stay empty; CodeBuddy passes its concrete model via env, Antigravity passes
    // builtinModel + reasoningEffort to the Worker. toolsMode still applies.
    const builtinModel = materialization.context.agent.builtinModel
    const runtimeType = materialization.context.agent.runtimeType
    const isCodeBuddy = runtimeType === 'codebuddy'
    const isAntigravity = runtimeType === 'antigravity'
    const selectedBuiltinModel = builtinModel?.trim() ?? ''
    const reasoningEffort = materialization.context.agent.reasoningEffort?.trim() || undefined
    return {
      providerEnv: isCodeBuddy && builtinModel ? { CODEBUDDY_MODEL: builtinModel } : {},
      ...(isAntigravity && selectedBuiltinModel
        ? {
            builtinModel: selectedBuiltinModel,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          }
        : {}),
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

  if (provider.modelApi === 'google.generative-ai') {
    return {
      providerEnv: {
        GEMINI_API_KEY: provider.apiKey,
        ...(provider.baseUrl ? { GOOGLE_GEMINI_BASE_URL: provider.baseUrl } : {}),
        ...(model ? { GEMINI_MODEL: model } : {}),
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
